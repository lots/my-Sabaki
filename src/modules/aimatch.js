// AI vs. AI match controller.
//
// This module is deliberately free of Electron, Preact, DOM and engine-process
// code so it can be unit tested in plain Node. Everything that touches a real
// engine, the game tree or the SGF goes through the `driver` object handed to
// the constructor (the Sabaki-side implementation lives in aimatchhost.js).
//
// Responsibilities of the controller:
//   - validate / normalise the match options
//   - drive the turn loop with strict alternation
//   - make sure a move is committed at most once (pause / stop / timeouts may
//     resolve an engine request that is no longer wanted)
//   - handle pause / resume / stop while an engine is generating
//   - recover from timeouts, crashes and illegal moves (bounded retries, then
//     a clean forfeit result)
//   - finish the match exactly once: resign, two passes (score the position),
//     stop or forfeit.
//
// Driver interface (all methods may be async unless noted):
//   beginMatch({options, context, session}) -> {positionId, sideToMove, moveNumber}
//   prepare(engineKey, ctx)   -> set per-side engine parameters (time/visits)
//   sync(engineKey, ctx)      -> replay the game up to ctx.positionId
//   generate(engineKey, ctx)  -> raw GTP answer to genmove
//   abort(engineKey)          -> best-effort interrupt of the running search
//   restart(engineKey)        -> stop + start the engine, resolve when ready
//   isAlive(engineKey)        -> boolean (process currently running)
//   commit(payload)           -> SYNCHRONOUS {ok, positionId, ...} | {ok:false, illegal?, message?}
//   scoreFinal(ctx)           -> {result, detail} | Promise thereof (after two passes)
//   finishMatch(info)         -> write RE / metadata / comments to the SGF
//
// `engineKey` is 'black' or 'white'. The host may map both keys onto the same
// physical engine process when the same engine was selected for both sides.

import EventEmitter from 'events'

export const AI_MATCH_BOARD_SIZES = [9, 13, 19]

export const AI_MATCH_RULES = ['Chinese', 'Japanese', 'AGA', 'New Zealand']

// Values understood by KataGo's `kata-set-rules` command.
export const AI_MATCH_RULE_CODES = {
  Chinese: 'chinese',
  Japanese: 'japanese',
  AGA: 'aga',
  'New Zealand': 'newzealand',
}

export const AI_MATCH_DEFAULTS = {
  boardSize: 9,
  komi: 6.5,
  rules: 'Chinese',
  moveTimeoutMs: 60000,
  abortGraceMs: 1500,
  maxRetries: 1,
}

export const AI_MATCH_STATUSES = ['idle', 'running', 'paused', 'stopping', 'ended']

const GTP_COLUMNS = 'ABCDEFGHJKLMNOPQRST'

export function oppositeColor(color) {
  return color === 'B' ? 'W' : 'B'
}

export function colorToEngineKey(color) {
  return color === 'B' ? 'black' : 'white'
}

export function engineKeyToColor(engineKey) {
  return engineKey === 'black' ? 'B' : 'W'
}

// Trim trailing zeros from a numeric string: 2.50 -> '2.5', 3.0 -> '3'.
export function trimScoreNumber(value) {
  let n = Number(value)
  if (!Number.isFinite(n)) return null
  let rounded = Math.round(n * 100) / 100
  if (Number.isInteger(rounded)) return String(rounded)
  return rounded.toFixed(2).replace(/0+$/, '').replace(/\.$/, '')
}

// Convert a GTP coordinate ("Q16", "pass") to a go-board vertex ([x, y] with
// y counted from the top). Returns null for invalid coordinates.
export function parseGtpVertex(value, size) {
  if (typeof value !== 'string') return null
  let match = /^([A-Za-z])\s*(\d{1,2})$/.exec(value.trim())

  if (match == null) return null

  let x = GTP_COLUMNS.indexOf(match[1].toUpperCase())
  let row = Number(match[2])
  let y = size - row

  if (x < 0 || x >= size || !Number.isInteger(row) || y < 0 || y >= size)
    return null

  return [x, y]
}

// Turn an engine's raw genmove answer into one of
//   {type: 'move', vertex, coord}
//   {type: 'pass', coord: 'pass'}
//   {type: 'resign', coord: 'resign'}
//   {type: 'invalid', reason}
export function classifyEngineMove(value, size) {
  let text = String(value == null ? '' : value).trim()

  if (text === '') return {type: 'invalid', reason: 'the engine returned an empty move'}

  let lowered = text.toLowerCase()

  if (lowered === 'pass') return {type: 'pass', coord: 'pass'}
  if (lowered === 'resign') return {type: 'resign', coord: 'resign'}

  let vertex = parseGtpVertex(lowered, size)

  if (vertex == null) {
    return {
      type: 'invalid',
      reason: `"${text}" is not a legal coordinate on a ${size}×${size} board`,
    }
  }

  return {type: 'move', vertex, coord: lowered.toUpperCase()}
}

// Parse a GTP `final_score` answer into an SGF RE value. Accepts "B+2.5",
// "W+0.5", "0", "Draw" and "Jigo"; returns null for anything else.
export function parseFinalScore(value) {
  let text = String(value == null ? '' : value).trim()

  if (text === '') return null

  let match = /^([BW])\s*\+\s*(\d+(?:\.\d+)?)$/i.exec(text)

  if (match != null) {
    let number = trimScoreNumber(match[2])
    if (number == null) return null
    return `${match[1].toUpperCase()}+${number}`
  }

  if (/^0(?:\.0+)?$/.test(text) || /^(draw|jigo)$/i.test(text)) return '0'

  return null
}

export function formatEngineResult(winner, suffix) {
  return `${winner}+${suffix}`
}

// SGF RE suffix for the different ways a match can be forfeited.
export function forfeitSuffix(failureType) {
  return failureType === 'timeout' ? 'Time' : 'Forfeit'
}

function describeSide(side) {
  let time =
    side.timeSec == null ? 'engine default' : `${trimScoreNumber(side.timeSec)}s`
  let visits =
    side.maxVisits == null ? 'engine default' : String(side.maxVisits)
  return `time/move: ${time}; visit limit: ${visits}`
}

// Human-readable match information written to the root GC property. Only
// standard SGF properties are used, so other viewers (including MultiGo Neo)
// simply ignore what they do not understand.
export function buildMatchMetadata({
  options,
  reason,
  result,
  detail,
  moveNumber,
}) {
  let lines = [
    'AI-vs-AI match generated by my-Sabaki.',
    `Black: ${options.black.engineName} (${describeSide(options.black)})`,
    `White: ${options.white.engineName} (${describeSide(options.white)})`,
    `Board: ${options.boardSize}×${options.boardSize}; komi: ${trimScoreNumber(options.komi)}; rules: ${options.rules}; handicap: none.`,
    `Watchdog: ${trimScoreNumber(options.moveTimeoutMs / 1000)}s per move; retries per turn: ${options.maxRetries}.`,
  ]
  let outcome = outcomeSentence({reason, result, detail, moveNumber})
  if (outcome !== '') lines.push(`Outcome: ${outcome}`)
  return lines.join('\n')
}

// The short note appended to the final move node's C property.
export function buildEndComment({
  options,
  reason,
  result,
  detail,
  moveNumber,
}) {
  let sentence = outcomeSentence({reason, result, detail, moveNumber})
  return sentence === '' ? '' : `${sentence}`
}

function outcomeSentence({reason, result, detail, moveNumber}) {
  let outcome = result == null ? '' : `Result: ${result}.`

  switch (reason) {
    case 'resign': {
      let who = /^B\+/.test(result || '') ? 'White' : 'Black'
      return `${who} resigned after move ${moveNumber}. ${outcome}`
    }
    case 'passes': {
      let text = `Two consecutive passes after move ${moveNumber}. ${outcome}`
      return detail == null || detail === ''
        ? text
        : `${text} Final score: ${detail}`
    }
    case 'timeout':
      return `A move timed out after move ${moveNumber}. ${outcome}${detail ? ` ${detail}` : ''}`
    case 'crash':
    case 'engine-error':
    case 'illegal':
      return `An engine failure ended the match after move ${moveNumber}. ${outcome}${detail ? ` ${detail}` : ''}`
    case 'stopped':
      return `Match stopped by the user after move ${moveNumber}. No result was recorded.`
    case 'error':
      return `Match stopped after move ${moveNumber} because of an error.${detail ? ` ${detail}` : ''}`
    default:
      return outcome
  }
}

function describeValue(value) {
  if (value == null) return ''
  return typeof value === 'string' ? value : String(value)
}

// Validate and normalise match options. Throws an Error with `.errors` (an
// array of friendly messages) when something is wrong.
export function normalizeMatchOptions(input = {}) {
  if (input == null || typeof input !== 'object') input = {}

  let errors = []
  let boardSize = Number(
    input.boardSize == null ? AI_MATCH_DEFAULTS.boardSize : input.boardSize,
  )

  if (!AI_MATCH_BOARD_SIZES.includes(boardSize))
    errors.push('Board size must be 9, 13 or 19.')

  let komi = Number(input.komi == null ? AI_MATCH_DEFAULTS.komi : input.komi)

  if (!Number.isFinite(komi) || komi < -100 || komi > 100)
    errors.push('Komi must be a number between -100 and 100.')

  let rules = input.rules == null ? AI_MATCH_DEFAULTS.rules : input.rules

  if (!AI_MATCH_RULES.includes(rules))
    errors.push(`Rules must be one of: ${AI_MATCH_RULES.join(', ')}.`)

  let moveTimeoutMs = Number(
    input.moveTimeoutMs == null
      ? AI_MATCH_DEFAULTS.moveTimeoutMs
      : input.moveTimeoutMs,
  )

  if (
    !Number.isFinite(moveTimeoutMs) ||
    moveTimeoutMs < 0 ||
    moveTimeoutMs > 60 * 60 * 1000
  )
    errors.push('Move timeout must be between 0 and 3600 seconds.')

  let abortGraceMs = Number(
    input.abortGraceMs == null
      ? AI_MATCH_DEFAULTS.abortGraceMs
      : input.abortGraceMs,
  )

  if (!Number.isFinite(abortGraceMs) || abortGraceMs < 0 || abortGraceMs > 60000)
    errors.push('Abort grace period must be between 0 and 60 seconds.')

  let maxRetries = Number(
    input.maxRetries == null
      ? AI_MATCH_DEFAULTS.maxRetries
      : input.maxRetries,
  )

  if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 5)
    errors.push('Retries must be a whole number between 0 and 5.')

  let normalizeSide = (sideKey) => {
    let side =
      input[sideKey] != null && typeof input[sideKey] === 'object'
        ? input[sideKey]
        : {}
    let engineName =
      describeValue(side.engineName).trim() ||
      describeValue(side.engine && side.engine.name).trim()

    if (engineName === '')
      errors.push(
        `Choose an engine for ${sideKey === 'black' ? 'Black' : 'White'}.`,
      )

    let timeSec =
      side.timeSec == null || side.timeSec === ''
        ? null
        : Number(side.timeSec)

    if (
      timeSec != null &&
      (!Number.isFinite(timeSec) || timeSec <= 0 || timeSec > 3600)
    )
      errors.push(
        `${sideKey === 'black' ? 'Black' : 'White'} time per move must be between 0 and 3600 seconds (leave empty for the engine default).`,
      )

    let maxVisits =
      side.maxVisits == null || side.maxVisits === ''
        ? null
        : Number(side.maxVisits)

    if (
      maxVisits != null &&
      (!Number.isInteger(maxVisits) || maxVisits < 1 || maxVisits > 10000000)
    )
      errors.push(
        `${sideKey === 'black' ? 'Black' : 'White'} visit limit must be a whole number of at least 1 (leave empty for the engine default).`,
      )

    return {...side, engineName, timeSec, maxVisits}
  }

  let black = normalizeSide('black')
  let white = normalizeSide('white')

  if (errors.length > 0) {
    let error = new Error(errors.join(' '))
    error.name = 'AiMatchOptionsError'
    error.errors = errors
    throw error
  }

  return {
    ...input,
    boardSize,
    komi,
    rules,
    moveTimeoutMs,
    abortGraceMs,
    maxRetries,
    black,
    white,
  }
}

// Only the plain, serialisable part of the options goes into UI snapshots.
export function publicMatchOptions(options) {
  if (options == null) return null

  let side = (key) => ({
    engineName: options[key].engineName,
    timeSec: options[key].timeSec ?? null,
    maxVisits: options[key].maxVisits ?? null,
  })

  return {
    boardSize: options.boardSize,
    komi: options.komi,
    rules: options.rules,
    moveTimeoutMs: options.moveTimeoutMs,
    maxRetries: options.maxRetries,
    black: side('black'),
    white: side('white'),
  }
}

export class AiMatchController extends EventEmitter {
  constructor({driver, clock = null} = {}) {
    super()

    if (driver == null) throw new Error('AiMatchController needs a driver.')

    this.driver = driver
    this.clock = {
      setTimeout: (clock && clock.setTimeout) || ((f, ms) => setTimeout(f, ms)),
      clearTimeout: (clock && clock.clearTimeout) || ((id) => clearTimeout(id)),
    }

    this._session = 0
    this._generation = 0
    this._resumeWaiters = []
    this._pending = null
    this._runPromise = null
    this._finishedSession = null
    this._stopRequested = false

    this.status = 'idle'
    this.options = null
    this.context = null
    this.moves = []
    this.moveNumber = 0
    this.sideToMove = null
    this.positionId = null
    this.consecutivePasses = 0
    this.turn = null
    this.result = null
    this.endReason = null
    this.detail = null
    this.error = null
    this.warnings = []
    this.finished = false
  }

  // --- Queries -----------------------------------------------------------

  get active() {
    return ['running', 'paused', 'stopping'].includes(this.status)
  }

  isActive() {
    return this.active
  }

  get sessionId() {
    return this._session
  }

  snapshot() {
    return {
      status: this.status,
      active: this.active,
      sessionId: this._session,
      options: publicMatchOptions(this.options),
      moves: this.moves.map((move) => ({...move})),
      moveNumber: this.moveNumber,
      sideToMove: this.sideToMove,
      consecutivePasses: this.consecutivePasses,
      turn: this.turn == null ? null : {...this.turn},
      result: this.result,
      endReason: this.endReason,
      detail: this.detail,
      error: this.error,
      warnings: this.warnings.slice(),
      finished: this.finished,
    }
  }

  emitChange(event) {
    let snapshot = this.snapshot()
    this.emit('change', snapshot, event)
    return snapshot
  }

  addWarning(message) {
    if (message == null || message === '') return
    this.warnings.push({type: 'note', message: String(message)})
    this.emitChange('warning')
  }

  // --- Controls ----------------------------------------------------------

  // Start a match. Returns a promise that resolves with the final snapshot
  // when the match ends. Throws synchronously when a match is already active
  // or the options are invalid.
  start(options = null, context = {}) {
    if (this.active) {
      let error = new Error('A match is already in progress.')
      error.code = 'AI_MATCH_BUSY'
      throw error
    }

    let normalized = normalizeMatchOptions(
      options == null ? this.options || {} : options,
    )

    let session = ++this._session

    this.options = normalized
    this.context = context || {}
    this.status = 'running'
    this.moves = []
    this.moveNumber = 0
    this.sideToMove = null
    this.positionId = null
    this.consecutivePasses = 0
    this.turn = null
    this.result = null
    this.endReason = null
    this.detail = null
    this.error = null
    this.warnings = []
    this.finished = false
    this._scoring = false
    this._stopRequested = false
    this._pending = null
    this._resumeWaiters = []
    this._finishedSession = null

    this.emitChange('start')

    this._runPromise = this._run(session).catch((error) =>
      this._finish(session, {
        reason: 'error',
        result: null,
        detail: error == null ? 'Unexpected error.' : error.message || String(error),
      }),
    )

    return this._runPromise
  }

  pause() {
    if (this.status !== 'running' || this._scoring) return false

    this.status = 'paused'
    this._cancelPending('pause')
    this.emitChange('pause')

    return true
  }

  resume() {
    if (this.status !== 'paused') return false

    this.status = 'running'
    this.emitChange('resume')
    this._wakeResumeWaiters()

    return true
  }

  // Request the match to stop. `status` becomes 'stopping' immediately so no
  // late engine answer can be committed any more; the returned promise
  // resolves once the engine request was interrupted and the SGF was updated.
  async stop() {
    if (this.status === 'idle' || this.status === 'ended')
      return this.snapshot()

    if (this.status !== 'stopping') {
      this._stopRequested = true
      this.status = 'stopping'
      this.turn = null
      this._cancelPending('stop')
      this.emitChange('stop')
    }

    this._wakeResumeWaiters()

    if (this._runPromise != null) return await this._runPromise

    return await this._finish(this._session, {
      reason: 'stopped',
      result: null,
      detail: null,
    })
  }

  // Forget a finished match so the setup UI can be shown again. The game tree
  // is left untouched; the next Start asks for a new game (and for saving the
  // current one if it is unsaved).
  reset() {
    if (this.active) return false

    this._session += 1
    this.status = 'idle'
    this.options = null
    this.context = null
    this.moves = []
    this.moveNumber = 0
    this.sideToMove = null
    this.positionId = null
    this.consecutivePasses = 0
    this.turn = null
    this.result = null
    this.endReason = null
    this.detail = null
    this.error = null
    this.warnings = []
    this.finished = false
    this._scoring = false
    this._stopRequested = false
    this._finishedSession = null
    this._runPromise = null

    this.emitChange('reset')

    return true
  }

  // --- Internals ---------------------------------------------------------

  _isCurrent(session) {
    return this._session === session
  }

  _wakeResumeWaiters() {
    let waiters = this._resumeWaiters
    this._resumeWaiters = []
    for (let waiter of waiters) waiter()
  }

  _waitForResume(session) {
    if (this.status !== 'paused' || this._session !== session)
      return Promise.resolve()

    return new Promise((resolve) => {
      this._resumeWaiters.push(resolve)
    })
  }

  _cancelPending(reason) {
    let pending = this._pending
    if (pending != null && typeof pending.cancel === 'function')
      pending.cancel(reason)
  }

  _forEachWaiter() {}

  _noteFailure(failure, color, engineKey, attempt) {
    let engineName = this.options[engineKey].engineName
    let text = failure.message

    if (text == null || text === '')
      text = `${engineName} (${color === 'B' ? 'Black' : 'White'}) failed to produce a move.`

    this.error = text
    this.warnings.push({
      type: failure.type,
      engineKey,
      color,
      attempt,
      message: text,
    })
    this.emitChange('warning')
  }

  async _run(session) {
    let outcome = null

    try {
      let begin = await this.driver.beginMatch({
        options: this.options,
        context: this.context,
        session,
      })

      if (!this._isCurrent(session) || this._stopRequested)
        return await this._finish(session, {
          reason: 'stopped',
          result: null,
          detail: null,
        })

      let options = this.options

      this.moveNumber =
        begin != null && Number.isFinite(begin.moveNumber)
          ? begin.moveNumber
          : 0
      this.sideToMove =
        begin != null && begin.sideToMove === 'W' ? 'W' : 'B'
      this.positionId = begin != null ? begin.positionId : null

      this.emitChange('ready')

      outer: while (this._isCurrent(session) && !this._stopRequested) {
        if (this.status === 'paused') {
          await this._waitForResume(session)
          continue
        }
        if (this.status !== 'running') break

        let color = this.sideToMove
        let engineKey = colorToEngineKey(color)
        let attempts = 0
        let committed = false

        inner: while (
          this._isCurrent(session) &&
          !this._stopRequested &&
          this.status === 'running' &&
          !committed
        ) {
          attempts += 1
          this.turn = {
            color,
            engineKey,
            engineName: options[engineKey].engineName,
            moveNumber: this.moveNumber + 1,
            attempt: attempts,
          }
          this.emitChange('turn')

          let generated = await this._generateAttempt(session, color, engineKey)

          if (
            !this._isCurrent(session) ||
            this._stopRequested ||
            this.status !== 'running'
          ) {
            // Whatever came back is no longer wanted (paused, stopping, or a
            // newer match was started). Discard it without committing.
            break inner
          }

          if (generated == null) break inner

          if (generated.kind === 'failure') {
            this._noteFailure(generated, color, engineKey, attempts)

            if (attempts >= 1 + options.maxRetries) {
              let winner = oppositeColor(color)
              outcome = {
                reason: generated.type,
                result: formatEngineResult(winner, forfeitSuffix(generated.type)),
                detail: generated.message,
              }
              this.turn = null
              break outer
            }

            continue inner
          }

          if (generated.kind === 'resign') {
            let winner = oppositeColor(color)
            outcome = {
              reason: 'resign',
              result: formatEngineResult(winner, 'Resign'),
              detail: `${options[engineKey].engineName} (${color === 'B' ? 'Black' : 'White'}) resigned at move ${this.moveNumber + 1}.`,
            }
            this.turn = null
            break outer
          }

          if (generated.kind !== 'move' && generated.kind !== 'pass') {
            outcome = {
              reason: 'error',
              result: null,
              detail: `Unexpected engine answer (${String(generated.kind)}).`,
            }
            this.turn = null
            break outer
          }

          // type is 'move' or 'pass' - ask the host to commit it. The host
          // performs the mutation synchronously, so pause/stop can never land
          // between the guard and the tree update.
          let payload = {
            color,
            engineKey,
            type: generated.type,
            vertex: generated.vertex == null ? null : generated.vertex,
            coord: generated.coord == null ? null : generated.coord,
            pass: generated.type === 'pass',
            moveNumber: this.moveNumber + 1,
            positionId: this.positionId,
            session,
          }

          let result

          try {
            result = this.driver.commit(payload)
          } catch (error) {
            result = {
              ok: false,
              reason: 'commit-error',
              message: error == null ? String(error) : error.message || String(error),
            }
          }

          if (result != null && result.ok === true) {
            this.positionId = result.positionId
            this.moveNumber += 1
            this.sideToMove = oppositeColor(color)
            this.consecutivePasses =
              generated.type === 'pass' ? this.consecutivePasses + 1 : 0
            this.moves.push({
              number: this.moveNumber,
              color,
              type: generated.type,
              coord:
                generated.coord == null
                  ? generated.type === 'pass'
                    ? 'pass'
                    : null
                  : generated.coord,
              vertex:
                generated.vertex == null ? null : [generated.vertex[0], generated.vertex[1]],
            })
            this.turn = null
            this.error = null
            this.emitChange(generated.type === 'pass' ? 'pass' : 'move')
            committed = true

            if (this.consecutivePasses >= 2) {
              outcome = {reason: 'passes', pendingScore: true}
              break outer
            }

            continue outer
          }

          if (result != null && result.illegal === true) {
            let failure = {
              kind: 'failure',
              type: 'illegal',
              message:
                result.message ||
                `${options[engineKey].engineName} returned an illegal move (${payload.coord || 'pass'}).`,
            }
            this._noteFailure(failure, color, engineKey, attempts)

            if (attempts >= 1 + options.maxRetries) {
              let winner = oppositeColor(color)
              outcome = {
                reason: 'illegal',
                result: formatEngineResult(winner, 'Forfeit'),
                detail: failure.message,
              }
              this.turn = null
              break outer
            }

            continue inner
          }

          if (
            !this._isCurrent(session) ||
            this._stopRequested ||
            this.status !== 'running'
          ) {
            break inner
          }

          // The host refused the commit for a structural reason (the game
          // tree changed under us, wrong turn, ...). Continuing could corrupt
          // the record, so end cleanly instead of guessing.
          outcome = {
            reason: 'error',
            result: null,
            detail:
              (result != null && result.message) ||
              'The game position changed during the match, so the match was stopped.',
          }
          break outer
        }

        if (outcome != null) break
        if (committed) continue
        if (this._stopRequested) break
        if (this.status !== 'running') continue
      }
    } catch (error) {
      outcome = {
        reason: 'error',
        result: null,
        detail: error == null ? 'Unexpected error.' : error.message || String(error),
      }
    }

    if (this._stopRequested)
      return await this._finish(session, {
        reason: 'stopped',
        result: null,
        detail: null,
      })

    if (outcome == null)
      return await this._finish(session, {
        reason: 'error',
        result: null,
        detail: 'The match ended unexpectedly.',
      })

    if (outcome.pendingScore === true) {
      let score = null

      this._scoring = true

      try {
        score = await this.driver.scoreFinal({
          session,
          options: this.options,
          positionId: this.positionId,
          moves: this.moves.slice(),
        })
      } catch (error) {
        this._scoring = false
        let detail = error == null ? String(error) : error.message || String(error)
        return await this._finish(session, {
          reason: 'passes',
          result: 'Void',
          detail: `Both engines passed, but the final position could not be scored: ${detail}`,
        })
      }

      this._scoring = false

      if (this._stopRequested || !this._isCurrent(session))
        return await this._finish(session, {
          reason: 'stopped',
          result: null,
          detail: null,
        })

      outcome = {
        reason: 'passes',
        result: (score != null && score.result) || 'Void',
        detail: score != null ? score.detail || null : null,
        score: score != null ? score : null,
      }
    }

    return await this._finish(session, outcome)
  }

  // One generation attempt: prepare + sync + genmove, raced against pause/stop
  // cancellation and the per-move wall-clock timeout. Returns:
  //   null                              (paused/stopped: discarded)
  //   {kind: 'move'|'pass'|'resign'...}  (classified engine answer)
  //   {kind: 'failure', type, message}   (timeout, crash, engine error, illegal)
  async _generateAttempt(session, color, engineKey) {
    let token = ++this._generation
    let attempt = {
      session,
      token,
      cancel: null,
      timer: null,
    }

    this._pending = attempt

    let ctx = {
      session,
      token,
      color,
      engineKey,
      positionId: this.positionId,
      moveNumber: this.moveNumber + 1,
      options: this.options,
    }

    let work = (async () => {
      try {
        if (typeof this.driver.prepare === 'function')
          await this.driver.prepare(engineKey, ctx)
        await this.driver.sync(engineKey, ctx)
        let raw = await this.driver.generate(engineKey, ctx)
        return {kind: 'ok', raw}
      } catch (error) {
        return {kind: 'error', error}
      }
    })()

    let cancelled = new Promise((resolve) => {
      attempt.cancel = (reason) => {
        if (attempt._settled) return
        attempt._settled = true
        resolve({kind: 'cancelled', reason})
      }
    })

    let timeoutMs = this.options.moveTimeoutMs
    let timeout =
      timeoutMs > 0
        ? new Promise((resolve) => {
            attempt.timer = this.clock.setTimeout(() => {
              if (attempt._settled) return
              attempt._settled = true
              resolve({kind: 'timeout'})
            }, timeoutMs)
          })
        : new Promise(() => {})

    let raced = await Promise.race([work, cancelled, timeout])

    if (attempt.timer != null) this.clock.clearTimeout(attempt.timer)
    if (this._pending === attempt) this._pending = null

    if (raced.kind === 'ok') {
      let classified = classifyEngineMove(raced.raw, this.options.boardSize)

      if (classified.type === 'invalid') {
        return {kind: 'failure', type: 'illegal', message: classified.reason}
      }

      // Normalise the answer to a discriminated union: {kind} is what the
      // turn loop switches on; {type} is kept for readability/metadata.
      return {kind: classified.type, ...classified}
    }

    if (raced.kind === 'error') {
      let alive = false

      try {
        alive = this.driver.isAlive(engineKey) === true
      } catch (error) {}

      let name = this.options[engineKey].engineName
      let message =
        raced.error == null
          ? ''
          : raced.error.message || String(raced.error)

      return {
        kind: 'failure',
        type: alive ? 'engine-error' : 'crash',
        message: alive
          ? `${name} failed to generate a move: ${message || 'unknown engine error'}`
          : `${name} stopped unexpectedly: ${message || 'the engine process exited'}`,
      }
    }

    if (raced.kind === 'timeout') {
      await this._interrupt(engineKey, work)

      let name = this.options[engineKey].engineName
      let seconds = Math.round((this.options.moveTimeoutMs / 1000) * 10) / 10

      return {
        kind: 'failure',
        type: 'timeout',
        message: `${name} did not answer within ${seconds} seconds.`,
      }
    }

    // Cancelled by pause() or stop().
    await this._interrupt(engineKey, work)

    return null
  }

  // Ask the engine to abort, wait a short grace period, and restart it if the
  // abandoned request did not settle. This is what keeps pause / stop / timeout
  // safe with engines that cannot interrupt a running genmove.
  async _interrupt(engineKey, work) {
    try {
      let result = this.driver.abort(engineKey)
      if (result != null && typeof result.catch === 'function')
        result.catch(() => {})
    } catch (error) {}

    let graceMs = this.options.abortGraceMs
    let settled = false
    let timer = null
    let workSettled = work.then(
      () => true,
      () => true,
    )

    if (graceMs <= 0) {
      settled = await Promise.race([
        workSettled,
        Promise.resolve(false),
      ])
    } else {
      settled = await Promise.race([
        workSettled,
        new Promise((resolve) => {
          timer = this.clock.setTimeout(() => resolve(false), graceMs)
        }),
      ])
      if (timer != null) this.clock.clearTimeout(timer)
    }

    if (settled) return

    try {
      await this.driver.restart(engineKey)
    } catch (error) {
      // The next attempt will surface a dead engine as a crash; nothing more
      // to do here.
    }
  }

  async _finish(session, {reason, result = null, detail = null, score = null}) {
    if (this._finishedSession === session) return this.snapshot()

    this._finishedSession = session

    if (this._stopRequested) {
      reason = 'stopped'
      result = null
    }

    this.status = 'ended'
    this.turn = null
    this._pending = null
    this.finished = false
    this.endReason = reason
    this.result = result
    this.detail = detail

    let info = {
      session,
      options: this.options,
      context: this.context,
      moves: this.moves.map((move) => ({...move})),
      moveNumber: this.moveNumber,
      positionId: this.positionId,
      sideToMove: this.sideToMove,
      consecutivePasses: this.consecutivePasses,
      reason,
      result,
      detail,
      score,
    }

    try {
      await this.driver.finishMatch(info)
    } catch (error) {
      this.error =
        error == null
          ? 'Could not update the SGF.'
          : error.message || String(error)
    }

    this.finished = true
    let snapshot = this.emitChange('end')
    this.emit('end', snapshot)

    return snapshot
  }
}

export default AiMatchController
