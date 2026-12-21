// Sabaki-side driver for AiMatchController (see aimatch.js for the controller
// itself). This is the only place where an AI match touches real engine
// processes, the game tree and the SGF.

import deadstones from '@sabaki/deadstones'
import influence from '@sabaki/influence'
import sgf from '@sabaki/sgf'

import * as gametree from './gametree.js'
import * as helper from './helper.js'
import * as sound from './sound.js'
import {
  AI_MATCH_RULE_CODES,
  buildEndComment,
  buildMatchMetadata,
  parseFinalScore,
  trimScoreNumber,
} from './aimatch.js'

const setting = {
  get: (key) => window.sabaki.setting.get(key),
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function engineConfigKey(engine) {
  return `${engine == null ? '' : engine.path}|${engine == null ? '' : engine.args || ''}`
}

export default class AiMatchHost {
  constructor(sabaki) {
    this.sabaki = sabaki

    // Active bindings: {black: EngineSyncer, white: EngineSyncer}. Both keys
    // may point at the same syncer when one engine plays both sides.
    this.bindings = null

    // Syncers attached by the AI match itself (as opposed to engines the user
    // attached by hand). Only these are ever detached/reused by the match UI.
    this.ownedSyncerIds = new Set()

    this._matchOptions = null
    this._legacy = false
    this._treeRootId = null
    this._rulesHonored = {black: false, white: false}
    this._warningsSeen = new Set()
    this.readyTimeoutMs = 60000
  }

  // --- Engine lifecycle --------------------------------------------------

  _syncer(engineKey) {
    let syncer = this.bindings == null ? null : this.bindings[engineKey]
    if (syncer == null)
      throw new Error(`No engine is bound to the ${engineKey} side.`)
    return syncer
  }

  _isAttached(syncer) {
    return this.sabaki.state.attachedEngineSyncers.includes(syncer)
  }

  _warnOnce(key, message) {
    if (this._warningsSeen.has(key)) return
    this._warningsSeen.add(key)

    let controller = this.sabaki.aiMatchController
    if (controller != null) controller.addWarning(message)
  }

  async _attachConfiguredEngine(engine) {
    let def = {
      name: engine.name || 'Engine',
      path: engine.path,
      args: engine.args || '',
      commands: engine.commands || '',
    }
    let [syncer] = this.sabaki.attachEngines([def])

    this.ownedSyncerIds.add(syncer.id)

    try {
      await this._waitForReady(syncer)
    } catch (error) {
      this.ownedSyncerIds.delete(syncer.id)
      try {
        await syncer.stop()
      } catch (stopError) {}
      this.sabaki.setState((state) => ({
        attachedEngineSyncers: state.attachedEngineSyncers.filter(
          (x) => x.id !== syncer.id,
        ),
      }))
      throw error
    }

    return syncer
  }

  async _waitForReady(syncer, timeoutMs = this.readyTimeoutMs) {
    let name = syncer.engine.name || 'Engine'
    let startedAt = Date.now()
    let sawRunning = false

    while (Date.now() - startedAt < timeoutMs) {
      let process = syncer.controller.process

      if (process == null) {
        if (sawRunning)
          throw new Error(`The engine “${name}” exited while starting.`)
      } else if (syncer.controller.process.pid == null) {
        throw new Error(`The engine “${name}” could not be started.`)
      } else {
        sawRunning = true
      }

      if (
        !syncer.suspended &&
        syncer.commands != null &&
        syncer.commands.length > 0 &&
        !syncer.controller.busy
      )
        return syncer

      await delay(40)
    }

    throw new Error(
      `The engine “${name}” did not become ready within ${Math.round(timeoutMs / 1000)} seconds.`,
    )
  }

  // Find (or attach) the engine processes for this match. For the dedicated
  // mode the options carry the configured engine definitions; the legacy
  // startEngineGame() path carries the ids of already attached syncers.
  async _ensureBindings(options, context) {
    let sabaki = this.sabaki
    let legacy = context != null && context.legacyPosition != null
    this._legacy = legacy

    if (legacy) {
      let resolve = (key) => {
        let engineRef = options[key].engine
        let syncer = sabaki.state.attachedEngineSyncers.find(
          (x) => x.id === (engineRef && engineRef.id),
        )
        if (syncer == null)
          throw new Error(
            `The engine “${options[key].engineName}” is no longer attached.`,
          )
        return syncer
      }

      this.bindings = {black: resolve('black'), white: resolve('white')}
      return
    }

    let desired = {
      black: options.black.engine && options.black.engine.config,
      white: options.white.engine && options.white.engine.config,
    }

    if (desired.black == null || desired.white == null)
      throw new Error('Both sides need a configured engine.')

    let same =
      engineConfigKey(desired.black) === engineConfigKey(desired.white)
    let used = new Set()

    let reusable = (engine) => {
      let candidates = [
        this.bindings && this.bindings.black,
        this.bindings && this.bindings.white,
        ...sabaki.state.attachedEngineSyncers,
      ]

      for (let syncer of candidates) {
        if (syncer == null || used.has(syncer.id)) continue
        if (!this.ownedSyncerIds.has(syncer.id)) continue
        if (!this._isAttached(syncer)) continue
        if (engineConfigKey(syncer.engine) !== engineConfigKey(engine)) continue
        return syncer
      }

      return null
    }

    let next = {black: null, white: null}

    if (same) {
      let syncer = reusable(desired.black)
      if (syncer == null) syncer = await this._attachConfiguredEngine(desired.black)
      next.black = syncer
      next.white = syncer
      used.add(syncer.id)
    } else {
      for (let key of ['black', 'white']) {
        let syncer = reusable(desired[key])
        if (syncer == null)
          syncer = await this._attachConfiguredEngine(desired[key])
        next[key] = syncer
        used.add(syncer.id)
      }
    }

    this.bindings = next

    // Publish the assignment first: detachEngines() only stops an active
    // match when one of its players is being detached, and the engines we are
    // about to release are by definition not players of this match.
    sabaki.setState({
      blackEngineSyncerId: next.black.id,
      whiteEngineSyncerId: next.white.id,
    })

    let unused = [...this.ownedSyncerIds].filter((id) => !used.has(id))
    for (let id of unused) this.ownedSyncerIds.delete(id)
    if (unused.length > 0) await sabaki.detachEngines(unused)
  }

  // --- Driver methods used by the controller ----------------------------

  async beginMatch({options, context}) {
    let sabaki = this.sabaki
    this._matchOptions = options
    this._treeRootId = null

    await this._ensureBindings(options, context)

    sabaki.setState({
      blackEngineSyncerId: this.bindings.black.id,
      whiteEngineSyncerId: this.bindings.white.id,
    })

    sabaki._aiMatchInternalTreeChange = true

    try {
      if (this._legacy) {
        let positionId = context.legacyPosition
        let tree = sabaki.inferredState.gameTree

        if (tree == null || tree.get(positionId) == null)
          throw new Error('The starting position is no longer in the game tree.')

        this._treeRootId = tree.root.id

        await this._applyRulesToEngines(options)
        sabaki.setMode('aimatch')

        return {
          positionId,
          sideToMove: sabaki.getPlayer(positionId) > 0 ? 'B' : 'W',
          moveNumber: 0,
        }
      }

      let tree = this._buildDedicatedTree(options)
      // loadGameTrees() closes whatever drawer is open (it is also used when
      // opening files). The match was most likely started from the AI Match
      // drawer, so remember that and put the live panel back afterwards.
      let drawerWasOpen = sabaki.state.openDrawer === 'aimatch'
      await sabaki.loadGameTrees([tree], {
        suppressAskForSave: true,
        clearHistory: true,
      })

      this._treeRootId = tree.root.id

      await this._applyRulesToEngines(options)
      sabaki.setMode('aimatch')
      if (drawerWasOpen) sabaki.openDrawer('aimatch')

      return {positionId: this._treeRootId, sideToMove: 'B', moveNumber: 0}
    } finally {
      sabaki._aiMatchInternalTreeChange = false
    }
  }

  // Per-turn engine parameters. Rules are set once per process in
  // _applyRulesToEngines(); time and visit limits are (re)applied here so a
  // shared or restarted process always honours the side that is to move.
  async prepare(engineKey, ctx) {
    let syncer = this._syncer(engineKey)
    let side = ctx.options[engineKey]
    let caps = syncer.commands || []
    let tasks = []

    if (side.timeSec != null) {
      if (caps.includes('time_settings'))
        tasks.push({
          name: 'time_settings',
          args: ['0', String(side.timeSec), '1'],
        })
      else if (caps.includes('time_per_move'))
        tasks.push({name: 'time_per_move', args: [String(side.timeSec)]})
      else
        this._warnOnce(
          `time-${syncer.id}`,
          `${side.engineName} has no time_settings/time_per_move command; its per-move time setting is ignored.`,
        )
    }

    if (side.maxVisits != null) {
      if (caps.includes('kata-set-param'))
        tasks.push({
          name: 'kata-set-param',
          args: ['maxVisits', String(side.maxVisits)],
        })
      else
        this._warnOnce(
          `visits-${syncer.id}`,
          `${side.engineName} does not support KataGo's kata-set-param; its visit limit is ignored.`,
        )
    }

    for (let command of tasks) {
      let response = await syncer.queueCommand(command)

      if (response != null && response.error)
        this._warnOnce(
          `cmd-${syncer.id}-${command.name}`,
          `${side.engineName} rejected ${command.name}: ${String(response.content || '').trim() || 'unknown error'}`,
        )
    }
  }

  async sync(engineKey, ctx) {
    let syncer = this._syncer(engineKey)
    let {gameTrees, gameIndex} = this.sabaki.state
    let tree = gameTrees[gameIndex]

    if (tree == null) throw new Error('No game is loaded.')
    if (tree.get(ctx.positionId) == null)
      throw new Error('The match position is no longer in the game tree.')

    await syncer.sync(tree, ctx.positionId)
  }

  async generate(engineKey, ctx) {
    let syncer = this._syncer(engineKey)
    let name = syncer.engine.name || 'Engine'
    let response

    try {
      response = await syncer.queueCommand({
        name: 'genmove',
        args: [ctx.color],
      })
    } catch (error) {
      throw new Error(
        `${name} did not answer genmove: ${error == null ? 'connection lost' : error.message || String(error)}`,
      )
    }

    if (response == null) throw new Error(`${name} gave no answer to genmove.`)
    if (response.error)
      throw new Error(
        `${name} rejected genmove: ${String(response.content || '').trim() || 'unknown error'}`,
      )

    return response.content
  }

  abort(engineKey) {
    let syncer = this.bindings == null ? null : this.bindings[engineKey]
    if (syncer == null) return undefined
    try {
      return syncer.sendAbort()
    } catch (error) {
      return undefined
    }
  }

  isAlive(engineKey) {
    let syncer = this.bindings == null ? null : this.bindings[engineKey]
    return syncer != null && !syncer.suspended
  }

  async restart(engineKey) {
    let syncer = this._syncer(engineKey)

    try {
      await syncer.stop()
    } catch (error) {}

    syncer.start()
    await this._waitForReady(syncer)

    // A fresh process has forgotten the rules we selected earlier.
    await this._applyRulesToEngines(this._matchOptions, [syncer])
  }

  // Synchronous on purpose: the controller checks its guards and the host
  // commits the tree update without yielding, so pause/stop can never land in
  // between and a move can never be committed twice.
  commit(payload) {
    let sabaki = this.sabaki
    let {gameTrees, gameIndex} = sabaki.state
    let tree = gameTrees[gameIndex]

    if (tree == null || tree.get(payload.positionId) == null)
      return {
        ok: false,
        reason: 'position-missing',
        message: 'The match position disappeared from the game tree.',
      }

    if (this._treeRootId != null && tree.root.id !== this._treeRootId)
      return {
        ok: false,
        reason: 'game-changed',
        message: 'A different game became active during the match.',
      }

    let color = payload.color
    let sign = color === 'B' ? 1 : -1
    let player = sabaki.getPlayer(payload.positionId)

    if ((player > 0 ? 'B' : 'W') !== color)
      return {
        ok: false,
        reason: 'wrong-turn',
        message: 'The game tree is not expecting a move by this side any more.',
      }

    let board = gametree.getBoard(tree, payload.positionId)
    let pass = payload.type === 'pass'
    let vertex = payload.vertex
    let capturing = false

    if (!pass) {
      if (
        vertex == null ||
        !Array.isArray(vertex) ||
        !board.has(vertex) ||
        board.get(vertex) !== 0
      )
        return {
          ok: false,
          illegal: true,
          message: `${payload.engineKey === 'black' ? 'Black' : 'White'} engine (${sabaki.state.aiMatch && sabaki.state.aiMatch.options ? sabaki.state.aiMatch.options[payload.engineKey].engineName : 'engine'}) returned an illegal move: the point ${payload.coord || '?'} is not empty.`,
        }

      let analysis = board.analyzeMove(sign, vertex)

      if (analysis.ko)
        return {
          ok: false,
          illegal: true,
          message: `${payload.engineKey === 'black' ? 'Black' : 'White'} engine returned an illegal move: ${payload.coord} repeats the previous board position (ko).`,
        }

      if (analysis.suicide)
        return {
          ok: false,
          illegal: true,
          message: `${payload.engineKey === 'black' ? 'Black' : 'White'} engine returned an illegal move: ${payload.coord} is suicide.`,
        }

      capturing = analysis.capturing
    }

    let sgfVertex = pass ? '' : sgf.stringifyVertex(vertex)
    let newTree
    let newPositionId

    try {
      newTree = tree.mutate((draft) => {
        newPositionId = draft.appendNode(payload.positionId, {
          [color]: [sgfVertex],
        })
      })
    } catch (error) {
      return {
        ok: false,
        reason: 'commit-error',
        message: `Could not add the move to the game tree: ${error.message || error}`,
      }
    }

    sabaki._aiMatchInternalTreeChange = true

    try {
      sabaki.setCurrentTreePosition(newTree, newPositionId)
    } finally {
      sabaki._aiMatchInternalTreeChange = false
    }

    try {
      if (pass) sound.playPass()
      else {
        sound.playPachi()
        if (capturing) sound.playCapture()
      }
    } catch (error) {}

    return {ok: true, positionId: newPositionId, pass, capturing}
  }

  // --- Scoring -----------------------------------------------------------

  async scoreFinal(ctx) {
    let sabaki = this.sabaki
    let {gameTrees, gameIndex} = sabaki.state
    let tree = gameTrees[gameIndex]
    let options = ctx.options

    if (tree == null) throw new Error('No game is loaded.')

    let groups = []
    let bySyncer = new Map()

    for (let sideKey of ['black', 'white']) {
      let syncer = this._syncer(sideKey)
      let group = bySyncer.get(syncer.id)
      if (group == null) {
        group = {syncer, sides: [], engineName: syncer.engine.name || 'Engine'}
        bySyncer.set(syncer.id, group)
        groups.push(group)
      }
      group.sides.push(sideKey)
    }

    let timeoutMs = Math.min(
      Math.max(3000, options.moveTimeoutMs || 0),
      10000,
    )

    let answers = await Promise.all(
      groups.map(async (group) => {
        try {
          let raw = await this._queryFinalScore(
            group.syncer,
            tree,
            ctx.positionId,
            timeoutMs,
          )
          let result = parseFinalScore(raw)

          if (result == null)
            return {
              group,
              error: `unrecognised final_score answer "${String(raw).trim()}"`,
            }

          return {group, result, raw: String(raw).trim()}
        } catch (error) {
          return {
            group,
            error:
              error == null
                ? 'final_score failed'
                : error.message || String(error),
          }
        }
      }),
    )

    for (let answer of answers) {
      if (answer.error == null) continue
      this._warnOnce(
        `score-${answer.group.syncer.id}-${answer.error}`,
        `Could not get final_score from ${answer.group.engineName}: ${answer.error}`,
      )
    }

    let valid = answers.filter((answer) => answer.result != null)

    if (valid.length > 0) {
      // Prefer an engine that accepted the rules selected for the match.
      let preferred = valid.find((answer) =>
        answer.group.sides.some((side) => this._rulesHonored[side]),
      )
      let chosen = preferred || valid[0]
      let parts = [
        `final_score reported by ${chosen.group.engineName}: ${chosen.result}`,
      ]

      for (let other of valid) {
        if (other === chosen) continue
        if (other.result === chosen.result) continue
        parts.push(`${other.group.engineName} reported ${other.result}`)
      }

      return {
        result: chosen.result,
        detail: parts.join('; '),
        source: 'engine',
        engineName: chosen.group.engineName,
        reports: valid.map((answer) => ({
          engineName: answer.group.engineName,
          result: answer.result,
          raw: answer.raw,
        })),
      }
    }

    return await this._scoreInApp(tree, ctx.positionId, options)
  }

  async _queryFinalScore(syncer, tree, positionId, timeoutMs) {
    if (!(syncer.commands || []).includes('final_score'))
      throw new Error('the engine does not support final_score')

    let work = (async () => {
      await syncer.sync(tree, positionId)
      let response = await syncer.queueCommand({name: 'final_score'})

      if (response == null) throw new Error('no response')
      if (response.error)
        throw new Error(
          String(response.content || '').trim() || 'final_score was rejected',
        )

      return response.content
    })()

    // Make sure a late rejection cannot become an unhandled rejection.
    work.catch(() => {})

    let timer = null
    let timedOut = Symbol('timeout')
    let raced = await Promise.race([
      work.then(
        (value) => ({ok: true, value}),
        (error) => ({ok: false, error}),
      ),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(timedOut), timeoutMs)
      }),
    ])

    if (timer != null) clearTimeout(timer)

    if (raced === timedOut) {
      try {
        let result = syncer.sendAbort()
        if (result != null && typeof result.catch === 'function')
          result.catch(() => {})
      } catch (error) {}
      throw new Error(
        `final_score did not answer within ${Math.round(timeoutMs / 1000)} seconds`,
      )
    }

    if (!raced.ok)
      throw new Error(
        raced.error == null
          ? 'final_score failed'
          : raced.error.message || String(raced.error),
      )

    return raced.value
  }

  // Fallback used only when no attached engine supplies a usable final_score:
  // Monte-Carlo dead-stone guess + the same area/territory scoring the Score
  // drawer uses. It is explicitly labelled as an estimate in the SGF comment.
  async _scoreInApp(tree, positionId, options) {
    let board = gametree.getBoard(tree, positionId).clone()
    let iterations = +setting.get('score.estimator_iterations') || 100
    let dead = []

    try {
      dead = await deadstones.guess(board.signMap, {finished: true, iterations})
    } catch (error) {
      dead = []
    }

    for (let vertex of dead) {
      let sign = board.get(vertex)
      if (sign === 0) continue
      board.setCaptures(-sign, (x) => x + 1)
      board.set(vertex, 0)
    }

    let areaMap = influence.areaMap(board.signMap)
    let score = helper.getScore(board, areaMap, {
      komi: options.komi,
      handicap: 0,
    })
    let method = helper.scoringMethodForRules(options.rules) || 'area'
    let diff =
      method === 'area' ? score.areaScore : score.territoryScore
    diff = Math.round(diff * 2) / 2

    let result =
      diff > 0
        ? `B+${trimScoreNumber(diff)}`
        : diff < 0
          ? `W+${trimScoreNumber(-diff)}`
          : '0'

    return {
      result,
      detail: `estimated in my-Sabaki with ${method} scoring after removing ${dead.length} dead stone(s) guessed by Monte Carlo; no engine supplied a usable final_score`,
      source: 'estimate',
    }
  }

  // --- Metadata / SGF ----------------------------------------------------

  async _applyRulesToEngines(options, onlySyncers = null) {
    let syncers =
      onlySyncers ||
      [...new Set([this.bindings.black, this.bindings.white])]

    for (let syncer of syncers) {
      if (syncer == null) continue

      let sides = ['black', 'white'].filter(
        (key) => this.bindings[key] === syncer,
      )
      let honored = false

      if ((syncer.commands || []).includes('kata-set-rules')) {
        try {
          let response = await syncer.queueCommand({
            name: 'kata-set-rules',
            args: [AI_MATCH_RULE_CODES[options.rules]],
          })
          honored = response != null && !response.error
        } catch (error) {
          honored = false
        }
      }

      for (let side of sides) {
        this._rulesHonored[side] = honored

        if (!honored)
          this._warnOnce(
            `rules-${syncer.id}`,
            `${syncer.engine.name || 'Engine'} does not accept rule selection over GTP (kata-set-rules); it keeps its own default rules. The SGF still records RU[${options.rules}].`,
          )
      }
    }
  }

  _buildDedicatedTree(options) {
    let sabaki = this.sabaki
    let date = new Date()
    let dateInfo = sgf.stringifyDates([
      [date.getFullYear(), date.getMonth() + 1, date.getDate()],
    ])
    let metadata = buildMatchMetadata({
      options,
      reason: null,
      result: null,
      detail: null,
      moveNumber: 0,
    })

    let empty = gametree.new()

    return empty.mutate((draft) => {
      let root = draft.root.id
      let rootData = {
        GM: ['1'],
        FF: ['4'],
        CA: ['UTF-8'],
        AP: [`${sabaki.appName}:${sabaki.version}`],
        SZ: [options.boardSize.toString()],
        KM: [trimScoreNumber(options.komi)],
        RU: [options.rules],
        PB: [options.black.engineName],
        PW: [options.white.engineName],
        DT: [dateInfo],
        GN: [`AI vs AI: ${options.black.engineName} vs ${options.white.engineName}`],
        EV: ['my-Sabaki AI vs. AI'],
        GC: [metadata],
      }

      for (let prop in rootData)
        draft.updateProperty(root, prop, rootData[prop])
    })
  }

  async finishMatch(info) {
    let sabaki = this.sabaki
    let {options, reason, result, detail} = info
    let {gameTrees, gameIndex} = sabaki.state
    let treeIndex =
      this._treeRootId == null
        ? -1
        : gameTrees.findIndex((tree) => tree.root.id === this._treeRootId)

    // The match never got as far as creating/reaching its game tree: there is
    // nothing to annotate (and we must not touch the user's current record).
    if (treeIndex < 0) return

    let tree = gameTrees[treeIndex]
    if (tree == null) return

    let lastPosition =
      info.positionId != null && tree.get(info.positionId) != null
        ? info.positionId
        : tree.root.id
    let metadata = buildMatchMetadata({
      options,
      reason,
      result,
      detail,
      moveNumber: info.moveNumber,
    })
    let endComment = buildEndComment({
      options,
      reason,
      result,
      detail,
      moveNumber: info.moveNumber,
    })

    let newTree = tree.mutate((draft) => {
      let root = draft.root.id

      if (result != null && result !== '')
        draft.updateProperty(root, 'RE', [result])
      else draft.removeProperty(root, 'RE')

      if (this._legacy) {
        let data = draft.get(root).data

        if (data.RU == null) draft.updateProperty(root, 'RU', [options.rules])
        if (data.KM == null)
          draft.updateProperty(root, 'KM', [trimScoreNumber(options.komi)])
        if (data.PB == null)
          draft.updateProperty(root, 'PB', [options.black.engineName])
        if (data.PW == null)
          draft.updateProperty(root, 'PW', [options.white.engineName])

        let existing = data.GC != null ? data.GC[0].trimEnd() : ''
        draft.updateProperty(
          root,
          'GC',
          [existing === '' ? metadata : `${existing}\n\n${metadata}`],
        )
      } else {
        draft.updateProperty(root, 'RU', [options.rules])
        draft.updateProperty(root, 'KM', [trimScoreNumber(options.komi)])
        draft.updateProperty(root, 'SZ', [String(options.boardSize)])
        draft.updateProperty(root, 'PB', [options.black.engineName])
        draft.updateProperty(root, 'PW', [options.white.engineName])
        draft.updateProperty(root, 'GC', [metadata])
      }

      if (endComment !== '' && draft.get(lastPosition) != null) {
        let existing = draft.get(lastPosition).data.C
        let text =
          existing != null && existing[0] != null && existing[0] !== ''
            ? `${existing[0].trimEnd()}\n\n${endComment}`
            : endComment
        draft.updateProperty(lastPosition, 'C', [text])
      }
    })

    sabaki._aiMatchInternalTreeChange = true

    try {
      if (treeIndex === sabaki.state.gameIndex) {
        sabaki.setCurrentTreePosition(newTree, sabaki.state.treePosition)
      } else {
        sabaki.setState({
          gameTrees: gameTrees.map((t, index) =>
            index === treeIndex ? newTree : t,
          ),
        })
      }
    } finally {
      sabaki._aiMatchInternalTreeChange = false
    }
  }
}
