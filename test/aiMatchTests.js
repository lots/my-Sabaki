import assert from 'assert'

import {
  AI_MATCH_DEFAULTS,
  AiMatchController,
  buildEndComment,
  buildMatchMetadata,
  classifyEngineMove,
  normalizeMatchOptions,
  parseFinalScore,
  parseGtpVertex,
  trimScoreNumber,
} from '../src/modules/aimatch.js'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate, {timeout = 1500, interval = 2} = {}) {
  let started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeout)
      throw new Error('waitFor: condition was not met in time')
    await sleep(interval)
  }
}

function deferred() {
  let resolve
  let reject
  let promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return {promise, resolve, reject}
}

const hang = () => new Promise(() => {})

function options(overrides = {}) {
  return {
    boardSize: 19,
    komi: 6.5,
    rules: 'Chinese',
    moveTimeoutMs: 1000,
    abortGraceMs: 10,
    maxRetries: 1,
    black: {engineName: 'Black Fake', timeSec: 1, maxVisits: null},
    white: {engineName: 'White Fake', timeSec: 1, maxVisits: null},
    ...overrides,
  }
}

// A completely in-memory driver. It models the contract the real Sabaki host
// (aimatchhost.js) implements, without engines, Electron or an SGF.
class FakeDriver {
  constructor({generate = {}, score = null, commitImpl = null} = {}) {
    this.generateImpl = generate
    this.score =
      score || {result: 'B+0.5', detail: 'final_score reported by Fake'}
    this.commitImpl = commitImpl
    this.alive = null
    this.illegal = new Set()

    this.calls = {
      beginMatch: [],
      prepare: [],
      sync: [],
      generate: [],
      abort: [],
      restart: [],
      commit: [],
      scoreFinal: [],
      finishMatch: [],
    }

    this.positionId = 'p0'
    this.moveNumber = 0
    this.sideToMove = 'B'
  }

  async beginMatch({options, context}) {
    this.calls.beginMatch.push({options, context})
    this.positionId = 'p0'
    this.moveNumber = 0
    this.sideToMove = 'B'
    return {positionId: 'p0', sideToMove: 'B', moveNumber: 0}
  }

  async prepare(engineKey, ctx) {
    this.calls.prepare.push({engineKey, ctx})
  }

  async sync(engineKey, ctx) {
    this.calls.sync.push({engineKey, positionId: ctx.positionId})
  }

  async generate(engineKey, ctx) {
    this.calls.generate.push({
      engineKey,
      color: ctx.color,
      positionId: ctx.positionId,
    })

    let source = this.generateImpl[engineKey]

    if (typeof source === 'function') return await source(ctx, this)

    if (Array.isArray(source)) {
      let next = source.length > 1 ? source.shift() : source[0]
      return await (typeof next === 'function' ? next(ctx, this) : next)
    }

    return source == null ? 'pass' : source
  }

  abort(engineKey) {
    this.calls.abort.push(engineKey)
  }

  async restart(engineKey) {
    this.calls.restart.push(engineKey)
  }

  isAlive(engineKey) {
    return this.alive == null ? true : this.alive[engineKey] !== false
  }

  commit(payload) {
    if (this.commitImpl != null) {
      let result = this.commitImpl(payload, this)
      if (result !== undefined) return result
    }

    if (payload.color !== this.sideToMove)
      return {ok: false, reason: 'wrong-turn', message: 'not this side’s turn'}

    if (payload.type === 'move' && this.illegal.has(payload.coord))
      return {
        ok: false,
        illegal: true,
        message: `illegal fake move: ${payload.coord}`,
      }

    this.calls.commit.push({...payload})
    this.moveNumber += 1
    this.sideToMove = payload.color === 'B' ? 'W' : 'B'
    this.positionId = `p${this.moveNumber}`

    return {
      ok: true,
      positionId: this.positionId,
      pass: payload.type === 'pass',
    }
  }

  async scoreFinal(ctx) {
    this.calls.scoreFinal.push(ctx)
    return this.score
  }

  async finishMatch(info) {
    this.calls.finishMatch.push(info)
  }
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

describe('AI match helpers', () => {
  it('normalises a minimal option set and fills in defaults', () => {
    let o = normalizeMatchOptions({
      black: {engineName: 'A'},
      white: {engineName: 'B'},
    })

    assert.strictEqual(o.boardSize, AI_MATCH_DEFAULTS.boardSize)
    assert.strictEqual(o.komi, AI_MATCH_DEFAULTS.komi)
    assert.strictEqual(o.rules, 'Chinese')
    assert.strictEqual(o.moveTimeoutMs, AI_MATCH_DEFAULTS.moveTimeoutMs)
    assert.strictEqual(o.maxRetries, 1)
    assert.strictEqual(o.black.timeSec, null)
    assert.strictEqual(o.black.maxVisits, null)
  })

  it('rejects bad board size, komi, rules, timeout, time, visits and missing engines', () => {
    assert.throws(
      () =>
        normalizeMatchOptions({
          boardSize: 10,
          komi: 'abc',
          rules: 'Martian',
          moveTimeoutMs: -1,
          maxRetries: 9,
          black: {engineName: 'A', timeSec: 0, maxVisits: 1.5},
          white: {},
        }),
      (error) => {
        assert.strictEqual(error.name, 'AiMatchOptionsError')
        let text = error.errors.join('\n')
        assert.match(text, /Board size/)
        assert.match(text, /Komi/)
        assert.match(text, /Rules/)
        assert.match(text, /Move timeout/)
        assert.match(text, /Retries/)
        assert.match(text, /Black time per move/)
        assert.match(text, /Black visit limit/)
        assert.match(text, /White/)
        return true
      },
    )
  })

  it('accepts the supported board sizes, rules and optional per-side settings', () => {
    for (let boardSize of [9, 13, 19]) {
      for (let rules of ['Chinese', 'Japanese', 'AGA', 'New Zealand']) {
        let o = normalizeMatchOptions({
          boardSize,
          rules,
          komi: -2.5,
          moveTimeoutMs: 5000,
          maxRetries: 0,
          abortGraceMs: 50,
          black: {engineName: 'A', timeSec: '2.5', maxVisits: '500'},
          white: {engineName: 'B', timeSec: null, maxVisits: null},
        })

        assert.strictEqual(o.boardSize, boardSize)
        assert.strictEqual(o.rules, rules)
        assert.strictEqual(o.komi, -2.5)
        assert.strictEqual(o.black.timeSec, 2.5)
        assert.strictEqual(o.black.maxVisits, 500)
        assert.strictEqual(o.white.timeSec, null)
      }
    }
  })

  it('parses GTP coordinates, including the skipped I column', () => {
    assert.deepStrictEqual(parseGtpVertex('Q16', 19), [15, 3])
    assert.deepStrictEqual(parseGtpVertex('a1', 19), [0, 18])
    assert.deepStrictEqual(parseGtpVertex('J9', 9), [8, 0])
    assert.strictEqual(parseGtpVertex('I5', 9), null)
    assert.strictEqual(parseGtpVertex('J10', 9), null)
    assert.strictEqual(parseGtpVertex('A0', 9), null)
    assert.strictEqual(parseGtpVertex('pass', 9), null)
    assert.strictEqual(parseGtpVertex('', 9), null)
    assert.strictEqual(parseGtpVertex(null, 9), null)
  })

  it('classifies engine answers', () => {
    assert.deepStrictEqual(classifyEngineMove(' Q16 ', 19), {
      type: 'move',
      vertex: [15, 3],
      coord: 'Q16',
    })
    assert.deepStrictEqual(classifyEngineMove('pass', 9), {
      type: 'pass',
      coord: 'pass',
    })
    assert.deepStrictEqual(classifyEngineMove('RESIGN', 9), {
      type: 'resign',
      coord: 'resign',
    })
    assert.strictEqual(classifyEngineMove('Z99', 9).type, 'invalid')
    assert.strictEqual(classifyEngineMove('', 9).type, 'invalid')
    assert.strictEqual(classifyEngineMove('resign now', 9).type, 'invalid')
    assert.strictEqual(classifyEngineMove(null, 9).type, 'invalid')
  })

  it('parses final_score answers into SGF RE values', () => {
    assert.strictEqual(parseFinalScore('W+0.50'), 'W+0.5')
    assert.strictEqual(parseFinalScore('B+2'), 'B+2')
    assert.strictEqual(parseFinalScore(' b + 3.5 '), 'B+3.5')
    assert.strictEqual(parseFinalScore('0'), '0')
    assert.strictEqual(parseFinalScore('0.0'), '0')
    assert.strictEqual(parseFinalScore('Draw'), '0')
    assert.strictEqual(parseFinalScore('Jigo'), '0')
    assert.strictEqual(parseFinalScore('W+Resign'), null)
    assert.strictEqual(parseFinalScore('too early to pass'), null)
    assert.strictEqual(parseFinalScore(''), null)
    assert.strictEqual(parseFinalScore(null), null)
    assert.strictEqual(trimScoreNumber(2.5), '2.5')
    assert.strictEqual(trimScoreNumber(3), '3')
  })

  it('writes standard match metadata and readable end comments', () => {
    let o = normalizeMatchOptions({
      boardSize: 13,
      komi: 7.5,
      rules: 'Japanese',
      moveTimeoutMs: 30000,
      black: {engineName: 'GNU Go', timeSec: 2, maxVisits: null},
      white: {engineName: 'KataGo', timeSec: null, maxVisits: 800},
    })

    let metadata = buildMatchMetadata({
      options: o,
      reason: 'passes',
      result: 'W+1.5',
      detail: 'final_score reported by GNU Go: W+1.5',
      moveNumber: 42,
    })

    assert.match(metadata, /AI-vs-AI match generated by my-Sabaki/)
    assert.match(metadata, /Black: GNU Go \(time\/move: 2s; visit limit: engine default\)/)
    assert.match(metadata, /White: KataGo \(time\/move: engine default; visit limit: 800\)/)
    assert.match(metadata, /Board: 13×13; komi: 7\.5; rules: Japanese/)
    assert.match(metadata, /Watchdog: 30s per move/)
    assert.match(metadata, /Outcome: Two consecutive passes after move 42\. Result: W\+1\.5\./)

    assert.match(
      buildEndComment({
        options: o,
        reason: 'resign',
        result: 'B+Resign',
        moveNumber: 12,
      }),
      /White resigned after move 12\. Result: B\+Resign\./,
    )
    assert.match(
      buildEndComment({
        options: o,
        reason: 'stopped',
        result: null,
        moveNumber: 5,
      }),
      /stopped by the user after move 5\. No result was recorded\./,
    )
    assert.match(
      buildEndComment({
        options: o,
        reason: 'timeout',
        result: 'W+Time',
        moveNumber: 9,
        detail: 'Black Fake did not answer.',
      }),
      /timed out after move 9\. Result: W\+Time\. Black Fake did not answer\./,
    )
  })
})

// ---------------------------------------------------------------------------
// Controller behaviour
// ---------------------------------------------------------------------------

describe('AiMatchController', () => {
  it('plays alternating moves and ends on two consecutive passes with a scored result', async () => {
    let driver = new FakeDriver({
      generate: {black: ['Q16', 'pass'], white: ['D4', 'pass']},
      score: {result: 'B+3.5', detail: 'final_score reported by Fake'},
    })
    let controller = new AiMatchController({driver})

    let final = await controller.start(options())

    assert.strictEqual(final.status, 'ended')
    assert.strictEqual(final.finished, true)
    assert.strictEqual(final.endReason, 'passes')
    assert.strictEqual(final.result, 'B+3.5')
    assert.strictEqual(final.detail, 'final_score reported by Fake')
    assert.strictEqual(final.active, false)

    assert.deepStrictEqual(
      final.moves.map((x) => [x.number, x.color, x.type, x.coord]),
      [
        [1, 'B', 'move', 'Q16'],
        [2, 'W', 'move', 'D4'],
        [3, 'B', 'pass', 'pass'],
        [4, 'W', 'pass', 'pass'],
      ],
    )

    assert.deepStrictEqual(
      driver.calls.commit.map((x) => [x.color, x.type, x.coord]),
      [
        ['B', 'move', 'Q16'],
        ['W', 'move', 'D4'],
        ['B', 'pass', 'pass'],
        ['W', 'pass', 'pass'],
      ],
    )

    // One sync+generate per committed move, in strict alternation.
    assert.deepStrictEqual(
      driver.calls.generate.map((x) => x.color),
      ['B', 'W', 'B', 'W'],
    )
    assert.deepStrictEqual(
      driver.calls.sync.map((x) => x.positionId),
      ['p0', 'p1', 'p2', 'p3'],
    )

    assert.strictEqual(driver.calls.scoreFinal.length, 1)
    assert.strictEqual(driver.calls.scoreFinal[0].positionId, 'p4')
    assert.strictEqual(driver.calls.finishMatch.length, 1)
    assert.strictEqual(driver.calls.finishMatch[0].reason, 'passes')
    assert.strictEqual(driver.calls.finishMatch[0].result, 'B+3.5')
    assert.strictEqual(driver.calls.finishMatch[0].moves.length, 4)
    assert.strictEqual(driver.calls.finishMatch[0].options.black.engineName, 'Black Fake')

    // UI snapshots never leak host-only engine handles.
    assert.strictEqual(final.options.black.engine, undefined)
    assert.strictEqual('context' in final, false)
  })

  it('ends on resignation without adding a fake move', async () => {
    let driver = new FakeDriver({generate: {black: ['Q16'], white: ['resign']}})
    let controller = new AiMatchController({driver})

    let final = await controller.start(options())

    assert.strictEqual(final.endReason, 'resign')
    assert.strictEqual(final.result, 'B+Resign')
    assert.strictEqual(final.moves.length, 1)
    assert.strictEqual(final.moves[0].coord, 'Q16')
    assert.strictEqual(driver.calls.commit.length, 1)
    assert.strictEqual(driver.calls.scoreFinal.length, 0)
    assert.strictEqual(driver.calls.finishMatch.length, 1)
    assert.match(final.detail, /White Fake \(White\) resigned at move 2/)
  })

  it('refuses a second start while a match is active, and allows a new one after the end', async () => {
    let gate = deferred()
    let driver = new FakeDriver({
      generate: {black: [() => gate.promise, 'pass'], white: ['pass']},
    })
    let controller = new AiMatchController({driver})

    let run = controller.start(options())
    await waitFor(() => driver.calls.generate.length === 1)

    assert.throws(() => controller.start(options()), (error) => {
      assert.strictEqual(error.code, 'AI_MATCH_BUSY')
      return true
    })

    gate.resolve('D4')
    let first = await run
    assert.strictEqual(first.endReason, 'passes')

    let second = await controller.start(options())
    assert.strictEqual(second.endReason, 'passes')
    assert.ok(second.sessionId > first.sessionId)
    assert.strictEqual(driver.calls.finishMatch.length, 2)
  })

  it('discards a late answer that arrives after stop, and never commits it', async () => {
    let gate = deferred()
    let driver = new FakeDriver({
      generate: {black: [() => gate.promise, 'D4'], white: ['pass']},
    })
    let controller = new AiMatchController({driver})

    let run = controller.start(options())
    await waitFor(() => driver.calls.generate.length === 1)

    let stopPromise = controller.stop()
    assert.strictEqual(controller.status, 'stopping')
    assert.strictEqual(controller.active, true)

    gate.resolve('Q16')
    let final = await stopPromise
    await run

    assert.strictEqual(final.status, 'ended')
    assert.strictEqual(final.endReason, 'stopped')
    assert.strictEqual(final.result, null)
    assert.strictEqual(final.moves.length, 0)
    assert.strictEqual(driver.calls.commit.length, 0)
    assert.strictEqual(driver.calls.finishMatch.length, 1)
    assert.strictEqual(driver.calls.finishMatch[0].reason, 'stopped')
    assert.ok(driver.calls.abort.includes('black'))

    // A second stop is a no-op: finishMatch must stay called exactly once.
    await controller.stop()
    assert.strictEqual(driver.calls.finishMatch.length, 1)
  })

  it('restarts an engine that does not settle within the abort grace period on stop', async () => {
    let gate = deferred()
    let driver = new FakeDriver({
      generate: {black: [() => gate.promise], white: ['pass']},
    })
    let controller = new AiMatchController({driver})

    let run = controller.start(options({abortGraceMs: 15, moveTimeoutMs: 5000}))
    await waitFor(() => driver.calls.generate.length === 1)

    let final = await controller.stop()
    assert.strictEqual(final.endReason, 'stopped')
    assert.deepStrictEqual(driver.calls.restart, ['black'])
    assert.strictEqual(driver.calls.commit.length, 0)

    // The abandoned engine answer is still ignored after the match ended.
    gate.resolve('Q16')
    await run
    await sleep(10)
    assert.strictEqual(controller.moves.length, 0)
    assert.strictEqual(driver.calls.commit.length, 0)
    assert.strictEqual(driver.calls.finishMatch.length, 1)
  })

  it('pauses while generating, discards the late answer, then resumes and commits the move once', async () => {
    let gate = deferred()
    let driver = new FakeDriver({
      generate: {black: [() => gate.promise, 'D4', 'pass'], white: ['pass']},
    })
    let controller = new AiMatchController({driver})

    let run = controller.start(options())
    await waitFor(() => driver.calls.generate.length === 1)

    assert.strictEqual(controller.pause(), true)
    assert.strictEqual(controller.status, 'paused')
    assert.strictEqual(controller.active, true)
    assert.strictEqual(controller.pause(), false)

    // The engine answers while we are paused: it must not be committed.
    gate.resolve('Q16')
    await sleep(30)
    assert.strictEqual(driver.calls.commit.length, 0)
    assert.strictEqual(controller.moves.length, 0)
    assert.strictEqual(controller.status, 'paused')
    assert.strictEqual(driver.calls.generate.length, 1)
    assert.ok(driver.calls.abort.includes('black'))

    assert.strictEqual(controller.resume(), true)
    assert.strictEqual(controller.resume(), false)

    let final = await run

    assert.strictEqual(final.endReason, 'passes')
    assert.deepStrictEqual(
      final.moves.map((x) => [x.color, x.coord]),
      [
        ['B', 'D4'],
        ['W', 'pass'],
        ['B', 'pass'],
      ],
    )
    // The abandoned Q16 never reached the tree; no move is duplicated.
    assert.deepStrictEqual(
      driver.calls.commit.map((x) => x.coord),
      ['D4', 'pass', 'pass'],
    )
    assert.strictEqual(driver.calls.finishMatch.length, 1)
    assert.strictEqual(driver.calls.finishMatch[0].moves.length, 3)
  })

  it('can be stopped while paused, and never asks the engine again', async () => {
    let gate = deferred()
    let driver = new FakeDriver({
      generate: {black: [() => gate.promise], white: ['pass']},
    })
    let controller = new AiMatchController({driver})

    let run = controller.start(options())
    await waitFor(() => driver.calls.generate.length === 1)
    controller.pause()

    let final = await controller.stop()
    await run

    assert.strictEqual(final.endReason, 'stopped')
    assert.strictEqual(final.result, null)
    assert.strictEqual(driver.calls.generate.length, 1)
    assert.strictEqual(driver.calls.commit.length, 0)
    assert.strictEqual(driver.calls.finishMatch.length, 1)
    gate.resolve('Q16')
  })

  it('recovers from a timeout: aborts, restarts after the grace period, retries once and continues', async () => {
    let calls = 0
    let driver = new FakeDriver({
      generate: {
        black: () => (++calls === 1 ? hang() : calls === 2 ? 'D4' : 'pass'),
        white: ['pass'],
      },
    })
    let controller = new AiMatchController({driver})

    let final = await controller.start(
      options({moveTimeoutMs: 20, abortGraceMs: 5, maxRetries: 1}),
    )

    assert.strictEqual(final.endReason, 'passes')
    assert.strictEqual(final.result, 'B+0.5')
    assert.deepStrictEqual(
      final.moves.map((x) => [x.color, x.coord]),
      [
        ['B', 'D4'],
        ['W', 'pass'],
        ['B', 'pass'],
      ],
    )
    assert.strictEqual(final.warnings.length, 1)
    assert.strictEqual(final.warnings[0].type, 'timeout')
    assert.strictEqual(final.warnings[0].attempt, 1)
    assert.ok(final.warnings[0].message.includes('Black Fake'))
    assert.deepStrictEqual(driver.calls.restart, ['black'])
    assert.strictEqual(final.error, null)
  })

  it('forfeits on time as W+Time when the timeout persists after the retry', async () => {
    let driver = new FakeDriver({
      generate: {black: [hang], white: ['pass']},
    })
    let controller = new AiMatchController({driver})

    let final = await controller.start(
      options({moveTimeoutMs: 15, abortGraceMs: 5, maxRetries: 1}),
    )

    assert.strictEqual(final.endReason, 'timeout')
    assert.strictEqual(final.result, 'W+Time')
    assert.strictEqual(final.moves.length, 0)
    assert.strictEqual(driver.calls.commit.length, 0)
    assert.deepStrictEqual(driver.calls.generate.map((x) => x.color), ['B', 'B'])
    assert.strictEqual(driver.calls.restart.length, 2)
    assert.strictEqual(final.warnings.length, 2)
    assert.strictEqual(driver.calls.finishMatch.length, 1)
    assert.strictEqual(driver.calls.finishMatch[0].result, 'W+Time')
    assert.match(final.detail, /did not answer within/)
  })

  it('treats a dead engine as a crash and recovers on the retry', async () => {
    let calls = 0
    let driver = new FakeDriver({
      generate: {
        black: () => {
          if (++calls === 1) throw new Error('GTP engine output has stopped')
          return calls === 2 ? 'D4' : 'pass'
        },
        white: ['pass'],
      },
    })
    driver.alive = {black: false}

    let controller = new AiMatchController({driver})
    let final = await controller.start(options())

    assert.strictEqual(final.endReason, 'passes')
    assert.strictEqual(final.result, 'B+0.5')
    assert.strictEqual(final.warnings.length, 1)
    assert.strictEqual(final.warnings[0].type, 'crash')
    assert.match(final.warnings[0].message, /stopped unexpectedly/)
  })

  it('forfeits as W+Forfeit when the crash persists', async () => {
    let driver = new FakeDriver({
      generate: {
        black: () => {
          throw new Error('GTP engine output has stopped')
        },
        white: ['pass'],
      },
    })
    driver.alive = {black: false}

    let controller = new AiMatchController({driver})
    let final = await controller.start(options())

    assert.strictEqual(final.endReason, 'crash')
    assert.strictEqual(final.result, 'W+Forfeit')
    assert.strictEqual(final.moves.length, 0)
    assert.strictEqual(driver.calls.generate.length, 2)
    assert.strictEqual(driver.calls.scoreFinal.length, 0)
    assert.strictEqual(driver.calls.finishMatch.length, 1)
    assert.match(final.detail, /stopped unexpectedly/)
  })

  it('treats an unrecognised coordinate as an illegal move: retries once, then W+Forfeit', async () => {
    // Recoverable: first answer is off-board, second is fine.
    let driver = new FakeDriver({
      generate: {black: ['Z99', 'D4', 'pass'], white: ['pass']},
    })
    let controller = new AiMatchController({driver})
    let final = await controller.start(options())

    assert.strictEqual(final.endReason, 'passes')
    assert.deepStrictEqual(
      final.moves.map((x) => x.coord),
      ['D4', 'pass', 'pass'],
    )
    assert.strictEqual(final.warnings[0].type, 'illegal')
    assert.match(final.warnings[0].message, /Z99/)

    // Persistent: both attempts are off-board.
    let driver2 = new FakeDriver({
      generate: {black: ['Z99'], white: ['pass']},
    })
    let controller2 = new AiMatchController({driver: driver2})
    let final2 = await controller2.start(options())

    assert.strictEqual(final2.endReason, 'illegal')
    assert.strictEqual(final2.result, 'W+Forfeit')
    assert.strictEqual(final2.moves.length, 0)
    assert.strictEqual(driver2.calls.commit.length, 0)
    assert.strictEqual(driver2.calls.generate.length, 2)
    assert.strictEqual(driver2.calls.finishMatch.length, 1)
  })

  it('treats a host-refused illegal commit as recoverable and never commits it', async () => {
    // Black says D4 twice (the retry repeats the same move); the host rejects
    // the first attempt as illegal (as if the point were occupied), accepts
    // the second. Black then passes to finish the game after White's pass.
    let blackCalls = 0
    let driver = new FakeDriver({
      generate: {
        black: () => (++blackCalls <= 2 ? 'D4' : 'pass'),
        white: ['pass'],
      },
    })
    let rejections = 0
    driver.commitImpl = (payload, self) => {
      if (payload.coord === 'D4') {
        rejections += 1
        if (rejections === 1)
          return {ok: false, illegal: true, message: 'D4 is occupied'}
      }
      return undefined
    }

    let controller = new AiMatchController({driver})
    let final = await controller.start(options({maxRetries: 1}))

    assert.strictEqual(final.endReason, 'passes')
    assert.deepStrictEqual(
      final.moves.map((x) => [x.color, x.coord]),
      [
        ['B', 'D4'],
        ['W', 'pass'],
        ['B', 'pass'],
      ],
    )
    // D4 was rejected once, then committed once: no duplicate in the record.
    assert.strictEqual(rejections, 2)
    assert.strictEqual(
      driver.calls.commit.filter((x) => x.coord === 'D4').length,
      1,
    )
    assert.strictEqual(final.warnings.length, 1)
    assert.strictEqual(final.warnings[0].type, 'illegal')
  })

  it('ends cleanly with an error when the host refuses the commit structurally', async () => {
    let driver = new FakeDriver({
      generate: {black: ['D4'], white: ['pass']},
      commitImpl: () => ({
        ok: false,
        reason: 'position-missing',
        message: 'The match position disappeared from the game tree.',
      }),
    })
    let controller = new AiMatchController({driver})
    let final = await controller.start(options())

    assert.strictEqual(final.endReason, 'error')
    assert.strictEqual(final.result, null)
    assert.strictEqual(final.moves.length, 0)
    assert.strictEqual(driver.calls.generate.length, 1)
    assert.strictEqual(driver.calls.finishMatch.length, 1)
    assert.match(final.detail, /disappeared/)
  })

  it('forfeits when the score request fails after two passes (result Void, not a crash)', async () => {
    let driver = new FakeDriver({
      generate: {black: ['pass'], white: ['pass']},
    })
    driver.scoreFinal = async () => {
      throw new Error('engine refused to score')
    }

    let controller = new AiMatchController({driver})
    let final = await controller.start(options())

    assert.strictEqual(final.endReason, 'passes')
    assert.strictEqual(final.result, 'Void')
    assert.match(final.detail, /could not be scored: engine refused to score/)
    assert.strictEqual(final.moves.length, 2)
    assert.strictEqual(driver.calls.finishMatch.length, 1)
  })

  it('does not finish twice when stop is called concurrently, and reset returns to idle', async () => {
    // Real engines answer asynchronously; yield to the event loop between
    // moves so the timer in stop()/waitFor() can actually fire.
    let driver = new FakeDriver({
      generate: {
        black: () => sleep(5).then(() => 'Q16'),
        white: () => sleep(5).then(() => 'D4'),
      },
    })
    let controller = new AiMatchController({driver})

    let run = controller.start(options())
    await waitFor(() => driver.calls.commit.length >= 2)

    let first = controller.stop()
    let second = controller.stop()
    let [a, b] = await Promise.all([first, second])
    await run

    assert.strictEqual(a.status, 'ended')
    assert.strictEqual(b.status, 'ended')
    assert.strictEqual(driver.calls.finishMatch.length, 1)
    assert.strictEqual(driver.calls.finishMatch[0].reason, 'stopped')

    assert.strictEqual(controller.reset(), true)
    let idle = controller.snapshot()
    assert.strictEqual(idle.status, 'idle')
    assert.strictEqual(idle.moves.length, 0)
    assert.strictEqual(idle.result, null)
    assert.strictEqual(idle.options, null)
    assert.strictEqual(controller.reset(), true)
    assert.strictEqual(controller.pause(), false)
    assert.strictEqual(controller.resume(), false)

    let idleStop = await controller.stop()
    assert.strictEqual(idleStop.status, 'idle')
    assert.strictEqual(driver.calls.finishMatch.length, 1)
  })

  it('never lets a paused match commit, even if a stale resume arrives after stop', async () => {
    let gate = deferred()
    let driver = new FakeDriver({
      generate: {black: [() => gate.promise, 'D4'], white: ['pass']},
    })
    let controller = new AiMatchController({driver})

    let run = controller.start(options())
    await waitFor(() => driver.calls.generate.length === 1)

    controller.pause()
    let stopPromise = controller.stop()
    gate.resolve('Q16')
    let final = await stopPromise
    await run

    // resume() after the end must be a no-op and cannot revive the match.
    assert.strictEqual(controller.resume(), false)
    await sleep(10)

    assert.strictEqual(final.endReason, 'stopped')
    assert.strictEqual(driver.calls.commit.length, 0)
    assert.strictEqual(driver.calls.finishMatch.length, 1)
    assert.strictEqual(controller.status, 'ended')
  })
})
