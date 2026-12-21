import fs from 'fs'
import EventEmitter from 'events'
import {basename, dirname, extname} from 'path'
import {ipcRenderer} from 'electron'
import {h} from 'preact'

import Board from '@sabaki/go-board'
import deadstones from '@sabaki/deadstones'
import gtp from '@sabaki/gtp'
import sgf from '@sabaki/sgf'

import i18n from '../i18n.js'
import EngineSyncer from './enginesyncer.js'
import {
  AI_MATCH_BOARD_SIZES,
  AI_MATCH_DEFAULTS,
  AI_MATCH_RULES,
  AiMatchController,
} from './aimatch.js'
import AiMatchHost from './aimatchhost.js'
import * as dialog from './dialog.js'
import * as fileformats from './fileformats/index.js'
import * as gametree from './gametree.js'
import * as gobantransformer from './gobantransformer.js'
import * as gtplogger from './gtplogger.js'
import * as helper from './helper.js'
import * as sound from './sound.js'
import {formatLineValue, normalizeLineColor} from './linecolor.js'
import {
  applyDimRectangle,
  findDimRangeAt,
  toDimEntries,
  toDimRange,
} from './dim.js'
import {pickSegmentAt} from './hittest.js'

deadstones.useFetch('./node_modules/@sabaki/deadstones/wasm/deadstones_bg.wasm')

const setting = {
  get: (key) => window.sabaki.setting.get(key),
  set: (key, value) => {
    window.sabaki.setting.set(key, value)
    return setting
  },
  events: {
    on: (id, event, f) => {
      if (event === 'change') {
        window.sabaki.setting.onDidChange(f)
      }
    },
  },
}

// Writes AR/LN for the lines and arrows of a node. Shared by the drawing tools
// and the erase gesture so the two can never write them differently.
function writeLineProperties(draft, nodeId, lines) {
  draft.removeProperty(nodeId, 'AR')
  draft.removeProperty(nodeId, 'LN')

  for (let {v1, v2, type, color} of lines) {
    let [p1, p2] = [v1, v2].map(sgf.stringifyVertex)
    if (p1 === p2) continue

    draft.addToProperty(
      nodeId,
      type === 'arrow' ? 'AR' : 'LN',
      formatLineValue(p1, p2, color),
    )
  }
}

// Writes DD (always standard SGF) plus its private colour companion SBKDD.
function writeDimProperties(draft, node, parentDims, ranges, colors) {
  if (ranges.length === 0) {
    // DD[] explicitly clears inherited dimming, so only drop the property when
    // there is nothing to clear.
    if (parentDims) draft.updateProperty(node.id, 'DD', [''])
    else draft.removeProperty(node.id, 'DD')
  } else {
    draft.updateProperty(node.id, 'DD', ranges)
  }

  let colorValues = ranges
    .filter((x) => colors[x] != null)
    .map((x) => `${colors[x]}:${x}`)

  if (colorValues.length > 0)
    draft.updateProperty(node.id, 'SBKDD', colorValues)
  else draft.removeProperty(node.id, 'SBKDD')
}

// The file dialogs start where the last one left off. Windows' common dialogs
// only remember that for the lifetime of the process, so the folder is kept in
// the settings file and handed to the dialog as `defaultPath`.
function dialogDirectory() {
  let directory = setting.get('app.last_directory')

  // A remembered folder can disappear (moved, unmounted, deleted); fall back to
  // the OS default rather than pointing the dialog at nothing.
  return directory != null && fs.existsSync(directory) ? directory : undefined
}

function rememberDirectory(filename) {
  let directory = filename == null ? null : dirname(filename)

  if (directory == null || directory === '.' || !fs.existsSync(directory))
    return

  setting.set('app.last_directory', directory)
}

function defaultAiMatchSetup() {
  return {
    boardSize: 9,
    komi: 6.5,
    rules: 'Chinese',
    blackEnginePath: null,
    whiteEnginePath: null,
    blackEngineName: null,
    whiteEngineName: null,
    blackTimeSec: null,
    whiteTimeSec: null,
    blackMaxVisits: null,
    whiteMaxVisits: null,
    moveTimeoutSec: 60,
  }
}

class Sabaki extends EventEmitter {
  constructor() {
    super()

    let emptyTree = gametree.new()

    this.state = {
      mode: 'play',
      openDrawer: null,
      busy: 0,
      fullScreen: false,
      showMenuBar: null,
      zoomFactor: null,

      representedFilename: null,
      gameIndex: 0,
      gameTrees: [emptyTree],
      gameCurrents: [{}],
      treePosition: emptyTree.root.id,

      // Bars

      selectedTool: 'stone_1',
      // Colour painted by the line/arrow tools; null = the theme's line colour.
      lineColor: null,
      // Tint of the dim tool's rectangle; null = the theme's dim colour.
      dimColor: null,
      scoringMethod: null,
      findText: '',
      findVertex: null,
      deadStones: [],
      blockedGuesses: [],
      estimateOverrides: {},

      // Goban

      highlightVertices: [],
      playVariation: null,
      analysisType: null,
      analysisValueType: null,
      coordinatesType: null,
      showAnalysis: null,
      showCoordinates: null,
      showMoveColorization: null,
      showMoveNumbers: null,
      moveNumbersType: null,
      showNextMoves: null,
      showSiblings: null,
      fuzzyStonePlacement: null,
      animateStonePlacement: null,
      boardTransformation: '',

      // Sidebar

      consoleLog: [],
      showLeftSidebar: setting.get('view.show_leftsidebar'),
      leftSidebarWidth: setting.get('view.leftsidebar_width'),
      showWinrateGraph: setting.get('view.show_winrategraph'),
      showGameGraph: setting.get('view.show_graph'),
      showCommentBox: setting.get('view.show_comments'),
      sidebarWidth: setting.get('view.sidebar_width'),
      graphGridSize: null,
      graphNodeSize: null,

      // Engines

      engines: null,
      attachedEngineSyncers: [],
      analyzingEngineSyncerId: null,
      blackEngineSyncerId: null,
      whiteEngineSyncerId: null,
      engineGameOngoing: null,
      aiMatch: null,
      aiMatchSetup: {
        ...defaultAiMatchSetup(),
        ...(setting.get('aimatch.setup') || {}),
      },
      analysisTreePosition: null,
      analysis: null,

      // Drawers

      preferencesTab: 'general',

      // Input Box

      showInputBox: false,
      inputBoxText: '',
      onInputBoxSubmit: helper.noop,
      onInputBoxCancel: helper.noop,

      // Info Overlay

      infoOverlayText: '',
      showInfoOverlay: false,
    }

    this.events = new EventEmitter()
    // App info will be set via IPC - use defaults initially
    this.appName = 'Sabaki'
    this.version = ''
    this._initAppInfo()

    // Window operations proxy
    this.window = {
      setFullScreen: (f) => window.sabaki.window.setFullScreen(f),
      isFullScreen: () => this._windowState.isFullScreen,
      isMaximized: () => this._windowState.isMaximized,
      isMinimized: () => this._windowState.isMinimized,
      setMenuBarVisibility: (v) => window.sabaki.window.setMenuBarVisibility(v),
      setProgressBar: (p) => window.sabaki.window.setProgressBar(p),
      getContentSize: () => this._windowState.contentSize,
      setContentSize: (w, h) => window.sabaki.window.setContentSize(w, h),
      close: () => window.sabaki.window.close(),
      on: (event, callback) => {
        this._windowListeners[event] = this._windowListeners[event] || []
        this._windowListeners[event].push(callback)
        return window.sabaki.window.on(event, callback)
      },
      removeListener: (event, callback) => {
        if (this._windowListeners[event]) {
          const idx = this._windowListeners[event].indexOf(callback)
          if (idx >= 0) this._windowListeners[event].splice(idx, 1)
        }
      },
      get autoHideMenuBar() {
        return !setting.get('view.show_menubar')
      },
      set autoHideMenuBar(v) {
        window.sabaki.window.setAutoHideMenuBar(v)
      },
      webContents: {
        undo: () => window.sabaki.webContents.undo(),
        redo: () => window.sabaki.webContents.redo(),
        toggleDevTools: () => window.sabaki.webContents.toggleDevTools(),
        getOSProcessId: () => window.sabaki.webContents.getOSProcessId(),
        get zoomFactor() {
          return setting.get('app.zoom_factor')
        },
        set zoomFactor(f) {
          window.sabaki.webContents.setZoomFactor(f)
        },
        set audioMuted(m) {
          window.sabaki.webContents.setAudioMuted(m)
        },
      },
    }

    this._windowState = {
      isFullScreen: false,
      isMaximized: false,
      isMinimized: false,
      contentSize: [0, 0],
    }
    this._windowListeners = {}
    this._setupWindowStateSync()

    this.treeHash = this.generateTreeHash()
    this.historyPointer = 0
    this.history = []
    this.recordHistory()

    // Set when the user picks a scoring method by hand; cleared whenever a
    // different game becomes active so the next record's RU property decides
    // again (see resolveScoringMethod).
    this.scoringMethodOverride = null

    // Dedicated AI-vs-AI match mode. The controller is pure logic (aimatch.js);
    // the host is the thin adapter to engines, the game tree and the SGF
    // (aimatchhost.js). The controller serialises every state change through
    // `aiMatch` in this.state.
    this._aiMatchInternalTreeChange = false
    this.aiMatchHost = new AiMatchHost(this)
    this.aiMatchController = new AiMatchController({driver: this.aiMatchHost})
    this.state.aiMatch = this.aiMatchController.snapshot()
    this.aiMatchController.on('change', () => this.syncAiMatchState())
    this.aiMatchController.on('end', (snapshot) => this.handleAiMatchEnd(snapshot))

    // Bind state to settings
    window.sabaki.setting.onDidChange(({key, value}) => {
      this.updateSettingState(key)
    })

    this.updateSettingState()
  }

  async _initAppInfo() {
    this.appName = await window.sabaki.app.getName()
    this.version = await window.sabaki.app.getVersion()
  }

  async _setupWindowStateSync() {
    // Initial state
    this._windowState.isFullScreen = await window.sabaki.window.isFullScreen()
    this._windowState.isMaximized = await window.sabaki.window.isMaximized()
    this._windowState.isMinimized = await window.sabaki.window.isMinimized()
    this._windowState.contentSize = await window.sabaki.window.getContentSize()

    // Listen for window events to keep state in sync
    window.sabaki.window.on('maximize', () => {
      this._windowState.isMaximized = true
    })
    window.sabaki.window.on('unmaximize', () => {
      this._windowState.isMaximized = false
    })
    window.sabaki.window.on('resize', async () => {
      this._windowState.contentSize =
        await window.sabaki.window.getContentSize()
    })
  }

  setState(change, callback = null) {
    if (typeof change === 'function') {
      change = change(this.state)
    }

    Object.assign(this.state, change)

    this.emit('change', {change, callback})
  }

  getInferredState(state) {
    let self = this

    return {
      get title() {
        let title = self.appName
        let {representedFilename, gameIndex, gameTrees} = state
        let t = i18n.context('sabaki.window')

        if (representedFilename) title = basename(representedFilename)

        if (gameTrees.length > 1) {
          title +=
            ' — ' +
            t((p) => `Game ${p.gameNumber}`, {
              gameNumber: gameIndex + 1,
            })
        }

        if (representedFilename && process.platform != 'darwin') {
          title += ' — ' + self.appName
        }

        return title
      },
      get gameTree() {
        return state.gameTrees[state.gameIndex]
      },
      get showSidebar() {
        return state.showGameGraph || state.showCommentBox
      },
      get gameInfo() {
        return self.getGameInfo()
      },
      get currentPlayer() {
        return self.getPlayer(state.treePosition)
      },
      get lastPlayer() {
        let node = this.gameTree.get(state.treePosition)

        return 'B' in node.data
          ? 1
          : 'W' in node.data
            ? -1
            : -this.currentPlayer
      },
      get board() {
        return gametree.getBoard(this.gameTree, state.treePosition)
      },
      get analyzingEngineSyncer() {
        return state.attachedEngineSyncers.find(
          (syncer) => syncer.id === state.analyzingEngineSyncerId,
        )
      },
      get winrateData() {
        return [
          ...this.gameTree.listCurrentNodes(
            state.gameCurrents[state.gameIndex],
          ),
        ].map((x) => x.data.SBKV && +x.data.SBKV[0])
      },
      get scoreLeadData() {
        return [
          ...this.gameTree.listCurrentNodes(
            state.gameCurrents[state.gameIndex],
          ),
        ].map((x) => x.data.SBKS && +x.data.SBKS[0])
      },
    }
  }

  get inferredState() {
    return this.getInferredState(this.state)
  }

  updateSettingState(key = null) {
    let data = {
      'app.zoom_factor': 'zoomFactor',
      'board.analysis_type': 'analysisType',
      'board.analysis_value_type': 'analysisValueType',
      'board.show_analysis': 'showAnalysis',
      'theme.current': 'currentThemeId',
      'view.show_menubar': 'showMenuBar',
      'view.show_coordinates': 'showCoordinates',
      'view.show_move_colorization': 'showMoveColorization',
      'view.show_move_numbers': 'showMoveNumbers',
      'view.move_numbers_type': 'moveNumbersType',
      'view.show_next_moves': 'showNextMoves',
      'view.show_siblings': 'showSiblings',
      'view.coordinates_type': 'coordinatesType',
      'view.fuzzy_stone_placement': 'fuzzyStonePlacement',
      'view.animated_stone_placement': 'animateStonePlacement',
      'graph.grid_size': 'graphGridSize',
      'graph.node_size': 'graphNodeSize',
      'engines.list': 'engines',
      'aimatch.setup': 'aiMatchSetup',
      'scoring.method': 'scoringMethod',
    }

    if (key == null) {
      for (let k in data) this.updateSettingState(k)
      return
    }

    if (key in data) {
      this.setState({[data[key]]: setting.get(key)})
    }
  }

  async waitForRender() {
    return new Promise((resolve) => this.setState({}, resolve))
  }

  // User Interface

  setMode(mode) {
    // A live AI match is played in its own mode; other modes would let the
    // user make moves or edit the tree while the engines are still playing.
    if (
      this.aiMatchController != null &&
      this.aiMatchController.isActive() &&
      mode !== 'aimatch'
    ) {
      this.flashInfoOverlay(
        i18n.t(
          'sabaki.engine',
          'The AI match is in progress. Pause and stop it before editing or navigating.',
        ),
      )
      return
    }

    if (this.state.mode === mode) return

    this.setState({estimateOverrides: {}})

    let stateChange = {mode}

    if (['scoring', 'estimator'].includes(mode)) {
      // Guess dead stones

      let {gameIndex, gameTrees, treePosition} = this.state
      let iterations = setting.get('score.estimator_iterations')
      let tree = gameTrees[gameIndex]

      // Pick area or territory from the record's rules before scoring starts.
      this.setState({scoringMethod: this.resolveScoringMethod()})

      deadstones
        .guess(gametree.getBoard(tree, treePosition).signMap, {
          finished: mode === 'scoring',
          iterations,
        })
        .then((result) => {
          this.setState({deadStones: result})
        })
    } else if (mode === 'edit') {
      this.focusCommentBox()
    }

    this.setState(stateChange)
    this.events.emit('modeChange')
  }

  // The method actually used for scoring: an explicit choice for this game wins,
  // then whatever the record's RU property implies, then the last method the
  // user picked (so hand-annotated records without RU behave consistently).
  resolveScoringMethod() {
    if (this.scoringMethodOverride != null) return this.scoringMethodOverride

    let {gameIndex, gameTrees} = this.state
    let tree = gameTrees[gameIndex]
    let rules = tree == null ? null : gametree.getRootProperty(tree, 'RU')

    return helper.scoringMethodForRules(rules) ?? setting.get('scoring.method')
  }

  // Called by the Score drawer and the Play > Scoring Method menu.
  setScoringMethod(method) {
    if (!['area', 'territory'].includes(method)) return

    this.scoringMethodOverride = method
    this.setState({scoringMethod: method})

    // Remember it as the fallback for records that carry no usable RU.
    setting.set('scoring.method', method)
  }

  focusCommentBox() {
    this.waitForRender().then(() => {
      let textarea = document.querySelector('#properties .edit textarea')
      if (textarea == null) return

      textarea.selectionStart = textarea.selectionEnd = 0
      textarea.focus()
    })
  }

  openCommentEditor(treePosition) {
    if (!setting.get('view.show_comments')) {
      setting.set('view.show_comments', true)
    }
    this.setState({showCommentBox: true})

    this.setCurrentTreePosition(this.inferredState.gameTree, treePosition)
    this.setMode('edit')
    this.focusCommentBox()
  }

  openDrawer(drawer) {
    this.setState({openDrawer: drawer})
  }

  closeDrawer() {
    this.openDrawer(null)
  }

  setBusy(busy) {
    let diff = busy ? 1 : -1
    this.setState((s) => ({busy: Math.max(s.busy + diff, 0)}))
  }

  showInfoOverlay(text) {
    this.setState({
      infoOverlayText: text,
      showInfoOverlay: true,
    })
  }

  hideInfoOverlay() {
    this.setState({showInfoOverlay: false})
  }

  flashInfoOverlay(text, duration = null) {
    if (duration == null) duration = setting.get('infooverlay.duration')

    this.showInfoOverlay(text)

    clearTimeout(this.hideInfoOverlayId)
    this.hideInfoOverlayId = setTimeout(() => this.hideInfoOverlay(), duration)
  }

  clearConsole() {
    this.setState({consoleLog: []})
  }

  // History Management

  recordHistory({prevGameIndex, prevTreePosition} = {}) {
    let currentEntry = this.history[this.historyPointer]
    let newEntry = {
      gameIndex: this.state.gameIndex,
      gameTrees: this.state.gameTrees,
      treePosition: this.state.treePosition,
      timestamp: Date.now(),
    }

    if (
      currentEntry != null &&
      helper.shallowEquals(currentEntry.gameTrees, newEntry.gameTrees)
    )
      return

    this.history = this.history.slice(
      -setting.get('edit.max_history_count'),
      this.historyPointer + 1,
    )

    if (
      currentEntry != null &&
      newEntry.timestamp - currentEntry.timestamp <
        setting.get('edit.history_batch_interval')
    ) {
      this.history[this.historyPointer] = newEntry
    } else {
      if (
        currentEntry != null &&
        prevGameIndex != null &&
        prevTreePosition != null
      ) {
        currentEntry.gameIndex = prevGameIndex
        currentEntry.treePosition = prevTreePosition
      }

      this.history.push(newEntry)
      this.historyPointer = this.history.length - 1
    }
  }

  clearHistory() {
    this.history = []
    this.recordHistory()
  }

  checkoutHistory(historyPointer) {
    if (this.aiMatchController.isActive()) return this._notifyAiMatchLocked()

    let entry = this.history[historyPointer]
    if (entry == null) return

    let gameTree = entry.gameTrees[entry.gameIndex]

    this.historyPointer = historyPointer
    this.setState({
      gameIndex: entry.gameIndex,
      gameTrees: entry.gameTrees,
      gameCurrents: entry.gameTrees.map((_) => ({})),
    })

    this.setCurrentTreePosition(gameTree, entry.treePosition, {
      clearCache: true,
    })
  }

  undo() {
    this.checkoutHistory(this.historyPointer - 1)
  }

  redo() {
    this.checkoutHistory(this.historyPointer + 1)
  }

  // File Management

  getEmptyGameTree() {
    let handicap = setting.get('game.default_handicap')
    let size = setting
      .get('game.default_board_size')
      .toString()
      .split(':')
      .map((x) => +x)
    let [width, height] = [size[0], size.slice(-1)[0]]
    let handicapStones = Board.fromDimensions(width, height)
      .getHandicapPlacement(handicap)
      .map(sgf.stringifyVertex)

    let sizeInfo = width === height ? width.toString() : `${width}:${height}`
    let date = new Date()
    let dateInfo = sgf.stringifyDates([
      [date.getFullYear(), date.getMonth() + 1, date.getDate()],
    ])

    return gametree.new().mutate((draft) => {
      let rootData = {
        GM: ['1'],
        FF: ['4'],
        CA: ['UTF-8'],
        AP: [`${this.appName}:${this.version}`],
        KM: [setting.get('game.default_komi')],
        SZ: [sizeInfo],
        DT: [dateInfo],
      }

      if (handicapStones.length > 0) {
        Object.assign(rootData, {
          HA: [handicap.toString()],
          AB: handicapStones,
        })
      }

      for (let prop in rootData) {
        draft.updateProperty(draft.root.id, prop, rootData[prop])
      }
    })
  }

  async newFile({
    playSound = false,
    showInfo = false,
    suppressAskForSave = false,
  } = {}) {
    if (this.aiMatchController.isActive()) return this._notifyAiMatchLocked()
    if (!suppressAskForSave && !(await this.askForSave())) return

    let [blackName, whiteName] = [
      this.state.blackEngineSyncerId,
      this.state.whiteEngineSyncerId,
    ]
      .map((id) =>
        this.state.attachedEngineSyncers.find((syncer) => syncer.id === id),
      )
      .map((syncer) => (syncer == null ? null : syncer.engine.name))

    let emptyTree = gametree.setGameInfo(this.getEmptyGameTree(), {
      blackName,
      whiteName,
    })

    await this.loadGameTrees([emptyTree], {suppressAskForSave: true})

    if (showInfo) this.openDrawer('info')
    if (playSound) sound.playNewGame()
  }

  async loadFile(
    filename = null,
    {suppressAskForSave = false, clearHistory = true} = {},
  ) {
    if (this.aiMatchController.isActive()) return this._notifyAiMatchLocked()
    if (!suppressAskForSave && !(await this.askForSave())) return

    let t = i18n.context('sabaki.file')

    if (!filename) {
      let result = await dialog.showOpenDialog({
        defaultPath: dialogDirectory(),
        properties: ['openFile'],
        filters: [
          ...fileformats.meta,
          {name: t('All Files'), extensions: ['*']},
        ],
      })

      if (result) filename = result[0]
      if (filename) {
        rememberDirectory(filename)
        this.loadFile(filename, {suppressAskForSave: true, clearHistory})
      }

      return
    }

    this.setBusy(true)

    let extension = extname(filename).slice(1)
    let gameTrees = []
    let success = true
    let lastProgress = -1

    try {
      let fileFormatModule = fileformats.getModuleByExtension(extension)

      gameTrees = fileFormatModule.parseFile(filename, (evt) => {
        if (evt.progress - lastProgress < 0.1) return
        this.window.setProgressBar(evt.progress)
        lastProgress = evt.progress
      })

      if (gameTrees.length == 0) throw true
    } catch (err) {
      await dialog.showMessageBox(t('This file is unreadable.'), 'warning')
      success = false
    }

    if (success) {
      await this.loadGameTrees(gameTrees, {
        suppressAskForSave: true,
        clearHistory,
      })

      this.setState({representedFilename: filename})
      this.fileHash = this.generateFileHash()

      // Covers files opened by drag & drop, the command line, or a second
      // window, so the next Open starts in the folder they came from too.
      rememberDirectory(filename)

      if (setting.get('game.goto_end_after_loading')) {
        this.goToEnd()
      }
    }

    this.setBusy(false)
  }

  async loadContent(content, extension, options = {}) {
    if (this.aiMatchController.isActive()) return this._notifyAiMatchLocked()
    this.setBusy(true)

    let t = i18n.context('sabaki.file')
    let gameTrees = []
    let success = true
    let lastProgress = -1

    try {
      let fileFormatModule = fileformats.getModuleByExtension(extension)

      gameTrees = fileFormatModule.parse(content, (evt) => {
        if (evt.progress - lastProgress < 0.1) return
        this.window.setProgressBar(evt.progress)
        lastProgress = evt.progress
      })

      if (gameTrees.length == 0) throw true
    } catch (err) {
      await dialog.showMessageBox(t('This file is unreadable.'), 'warning')
      success = false
    }

    if (success) {
      await this.loadGameTrees(gameTrees, options)
    }

    this.setBusy(false)
  }

  async loadGameTrees(
    gameTrees,
    {suppressAskForSave = false, clearHistory = true} = {},
  ) {
    if (!suppressAskForSave && !(await this.askForSave())) return

    this.setBusy(true)
    if (this.state.openDrawer !== 'gamechooser') this.closeDrawer()
    this.setMode('play')

    await helper.wait(setting.get('app.loadgame_delay'))

    if (gameTrees.length > 0) {
      // A new record: no hand-picked scoring method carries over.
      this.scoringMethodOverride = null

      this.setState({
        representedFilename: null,
        gameIndex: 0,
        gameTrees,
        gameCurrents: gameTrees.map((_) => ({})),
        boardTransformation: '',
      })

      let [firstTree] = gameTrees
      this.setCurrentTreePosition(firstTree, firstTree.root.id, {
        clearCache: true,
      })

      this.treeHash = this.generateTreeHash()
      this.fileHash = this.generateFileHash()

      if (clearHistory) this.clearHistory()
    }

    this.setBusy(false)
    this.window.setProgressBar(-1)
    this.events.emit('fileLoad')

    if (gameTrees.length > 1) {
      await helper.wait(setting.get('gamechooser.show_delay'))
      this.openDrawer('gamechooser')
    }
  }

  async saveFile(filename = null, confirmExtension = true) {
    let t = i18n.context('sabaki.file')

    if (!filename || (confirmExtension && extname(filename) !== '.sgf')) {
      let cancel = false
      let result = await dialog.showSaveDialog({
        defaultPath: filename ?? dialogDirectory(),
        filters: [
          fileformats.sgf.meta,
          {name: t('All Files'), extensions: ['*']},
        ],
      })

      if (result) await this.saveFile(result, false)
      cancel = !result

      return !cancel
    }

    this.setBusy(true)
    fs.writeFileSync(filename, this.getSGF())

    this.setBusy(false)
    this.setState({representedFilename: filename})

    this.treeHash = this.generateTreeHash()
    this.fileHash = this.generateFileHash()

    rememberDirectory(filename)

    return true
  }

  getSGF() {
    let {gameTrees} = this.state

    gameTrees = gameTrees.map((tree) =>
      tree.mutate((draft) => {
        draft.updateProperty(draft.root.id, 'AP', [
          `${this.appName}:${this.version}`,
        ])
        draft.updateProperty(draft.root.id, 'CA', ['UTF-8'])
      }),
    )

    this.setState({gameTrees})
    this.recordHistory()

    return sgf.stringify(
      gameTrees.map((tree) => tree.root),
      {
        linebreak: setting.get('sgf.format_code') ? helper.linebreak : '',
      },
    )
  }

  getBoardAscii() {
    let {boardTransformation} = this.state
    let tree = this.state.gameTrees[this.state.gameIndex]
    let board = gametree.getBoard(tree, this.state.treePosition)
    let signMap = gobantransformer.transformMap(
      board.signMap,
      boardTransformation,
    )
    let markerMap = gobantransformer.transformMap(
      board.markers,
      boardTransformation,
    )
    let lines = board.lines.map((l) =>
      gobantransformer.transformLine(
        l,
        boardTransformation,
        board.width,
        board.height,
      ),
    )

    let height = signMap.length
    let width = height === 0 ? 0 : signMap[0].length
    let result = []
    let lb = helper.linebreak

    let getIndexFromVertex = ([x, y]) => {
      let rowLength = 4 + width * 2
      return rowLength + rowLength * y + 1 + x * 2 + 1
    }

    // Make empty board

    result.push('+')
    for (let x = 0; x < width; x++) result.push('-', '-')
    result.push('-', '+', lb)

    for (let y = 0; y < height; y++) {
      result.push('|')
      for (let x = 0; x < width; x++) result.push(' ', '.')
      result.push(' ', '|', lb)
    }

    result.push('+')
    for (let x = 0; x < width; x++) result.push('-', '-')
    result.push('-', '+', lb)

    for (let vertex of board.getHandicapPlacement(9)) {
      result[getIndexFromVertex(vertex)] = ','
    }

    // Place markers & stones

    let data = {
      plain: ['O', null, 'X'],
      circle: ['W', 'C', 'B'],
      square: ['@', 'S', '#'],
      triangle: ['Q', 'T', 'Y'],
      cross: ['P', 'M', 'Z'],
      label: ['O', null, 'X'],
    }

    for (let x = 0; x < width; x++) {
      for (let y = 0; y < height; y++) {
        let i = getIndexFromVertex([x, y])
        let s = signMap[y][x]

        if (!markerMap[y][x] || !(markerMap[y][x].type in data)) {
          if (s !== 0) result[i] = data.plain[s + 1]
        } else {
          let {type, label} = markerMap[y][x]

          if (type !== 'label' || s !== 0) {
            result[i] = data[type][s + 1]
          } else if (
            s === 0 &&
            label.length === 1 &&
            isNaN(parseFloat(label))
          ) {
            result[i] = label.toLowerCase()
          }
        }
      }
    }

    result = result.join('')

    // Add lines & arrows

    for (let {v1, v2, type} of lines) {
      result += `{${type === 'arrow' ? 'AR' : 'LN'} ${board.stringifyVertex(
        v1,
      )} ${board.stringifyVertex(v2)}}${lb}`
    }

    return (lb + result.trim())
      .split(lb)
      .map((l) => `$$ ${l}`)
      .join(lb)
  }

  generateTreeHash() {
    return this.state.gameTrees.map((tree) => tree.getHash()).join('-')
  }

  generateFileHash() {
    let {representedFilename} = this.state
    if (!representedFilename) return null

    try {
      let content = fs.readFileSync(representedFilename, 'utf8')
      return helper.hash(content)
    } catch (err) {}

    return null
  }

  async askForSave() {
    let t = i18n.context('sabaki.file')
    let hash = this.generateTreeHash()

    if (hash !== this.treeHash) {
      let answer = await dialog.showMessageBox(
        t('Your changes will be lost if you close this file without saving.'),
        'warning',
        [t('Save'), t("Don't Save"), t('Cancel')],
        2,
      )

      if (answer === 0) return this.saveFile(this.state.representedFilename)
      else if (answer === 2) return false
    }

    return true
  }

  async askForReload() {
    let t = i18n.context('sabaki.file')
    let hash = this.generateFileHash()

    if (hash != null && hash !== this.fileHash) {
      let answer = await dialog.showMessageBox(
        t(
          (p) =>
            [
              `This file has been changed outside of ${p.appName}.`,
              'Do you want to reload the file? Your changes will be lost.',
            ].join('\n'),
          {appName: this.appName},
        ),
        'warning',
        [t('Reload'), t("Don't Reload")],
        1,
      )

      if (answer === 0) {
        this.loadFile(this.state.representedFilename, {
          suppressAskForSave: true,
          clearHistory: false,
        })
      } else {
        this.treeHash = null
      }

      this.fileHash = hash
    }
  }

  // Playing

  clickVertex(
    vertex,
    {button = 0, ctrlKey = false, x = 0, y = 0, cellOffset = null} = {},
  ) {
    // Board clicks are ignored during an AI match: the engines own the game.
    if (
      this.state.mode === 'aimatch' ||
      (this.aiMatchController != null && this.aiMatchController.isActive())
    )
      return

    this.closeDrawer()

    let t = i18n.context('sabaki.play')
    let {gameTrees, gameIndex, gameCurrents, treePosition} = this.state
    let tree = gameTrees[gameIndex]
    let board = gametree.getBoard(tree, treePosition)
    let node = tree.get(treePosition)

    if (typeof vertex == 'string') {
      vertex = board.parseVertex(vertex)
    }

    let [vx, vy] = vertex

    if (['play', 'autoplay'].includes(this.state.mode)) {
      if (button === 0) {
        if (board.get(vertex) === 0) {
          this.makeMove(vertex, {
            generateEngineMove: this.state.engineGameOngoing == null,
          })
        } else if (
          board.markers[vy][vx] != null &&
          board.markers[vy][vx].type === 'point' &&
          setting.get('edit.click_currentvertex_to_remove')
        ) {
          this.removeNode(treePosition)
        }
      } else if (button === 2) {
        if (
          board.markers[vy][vx] != null &&
          board.markers[vy][vx].type === 'point'
        ) {
          // Show annotation context menu

          this.openCommentMenu(treePosition, {x, y})
        } else if (
          this.state.analysis != null &&
          this.state.analysisTreePosition === this.state.treePosition
        ) {
          // Show analysis context menu

          let {sign, variations} = this.state.analysis
          let variation = variations.find((x) =>
            helper.vertexEquals(x.vertex, vertex),
          )

          if (variation != null) {
            let maxVisitsWin = Math.max(
              ...variations.map((x) => x.visits * x.winrate),
            )
            let strength =
              Math.round(
                (variation.visits * variation.winrate * 8) / maxVisitsWin,
              ) + 1
            let annotationProp =
              strength >= 8
                ? 'TE'
                : strength >= 5
                  ? 'IT'
                  : strength >= 3
                    ? 'DO'
                    : 'BM'
            let annotationValues = {BM: '1', DO: '', IT: '', TE: '1'}
            let winrate =
              Math.round(
                (sign > 0 ? variation.winrate : 100 - variation.winrate) * 100,
              ) / 100
            let startNodeProperties = {
              [annotationProp]: [annotationValues[annotationProp]],
              SBKV: [winrate.toString()],
            }
            if (Number.isFinite(variation.scoreLead)) {
              let scoreLead = Math.round(sign * variation.scoreLead * 100) / 100
              startNodeProperties.SBKS = [scoreLead.toString()]
            }
            this.openVariationMenu(sign, variation.moves, {
              x,
              y,
              startNodeProperties,
            })
          }
        }
      }
    } else if (this.state.mode === 'edit') {
      if (ctrlKey) {
        // Add coordinates to comment

        let coord = board.stringifyVertex(vertex)
        let commentText = node.data.C ? node.data.C[0] : ''

        let newTree = tree.mutate((draft) => {
          draft.updateProperty(
            node.id,
            'C',
            commentText !== '' ? [commentText.trim() + ' ' + coord] : [coord],
          )
        })

        this.setCurrentTreePosition(newTree, node.id)
        return
      }

      let tool = this.state.selectedTool

      if (button === 2) {
        // Right mouse click

        if (['stone_1', 'stone_-1'].includes(tool)) {
          // Switch stone tool

          tool = tool === 'stone_1' ? 'stone_-1' : 'stone_1'
        } else if (['number', 'label'].includes(tool)) {
          // Show label editing context menu

          helper.popupMenu(
            [
              {
                label: t('&Edit Label'),
                click: async () => {
                  let value = await dialog.showInputBox(t('Enter label text'))
                  if (value == null) return

                  this.useTool('label', vertex, value)
                },
              },
            ],
            x,
            y,
          )

          return
        } else if (['line', 'arrow', 'dim'].includes(tool)) {
          // Erase the mark under the cursor instead of drawing a new one

          this.eraseMarkup(tool, vertex, cellOffset)
          return
        }
      }

      if (['line', 'arrow', 'dim'].includes(tool)) {
        // Remember clicked vertex and pass as an argument the second time

        if (!this.editVertexData || this.editVertexData[0] !== tool) {
          this.useTool(tool, vertex)
          this.editVertexData = [tool, vertex]
        } else {
          this.useTool(tool, this.editVertexData[1], vertex)
          this.editVertexData = null
        }
      } else {
        this.useTool(tool, vertex)
        this.editVertexData = null
      }
    } else if (['scoring', 'estimator'].includes(this.state.mode)) {
      if (button !== 0) return

      if (board.get(vertex) === 0) {
        // Clicking an empty point overrides its estimated territory, cycling it
        // one step (neutral -> black -> white) per click. The stored value is
        // the step offset in [1, 2]; a third click completes the cycle and
        // drops the override entirely, so the map only ever holds real overrides.
        let [x, y] = vertex
        let key = x + ',' + y
        let {[key]: current = 0, ...rest} = this.state.estimateOverrides
        let next = (current + 1) % 3

        this.setState({
          estimateOverrides: next === 0 ? rest : {...rest, [key]: next},
        })
        return
      }

      let {mode, deadStones} = this.state
      let dead = deadStones.some((v) => helper.vertexEquals(v, vertex))
      let stones =
        mode === 'estimator'
          ? board.getChain(vertex)
          : board.getRelatedChains(vertex)

      if (!dead) {
        deadStones = [...deadStones, ...stones]
      } else {
        deadStones = deadStones.filter(
          (v) => !stones.some((w) => helper.vertexEquals(v, w)),
        )
      }

      // Toggling life/death recomputes the area map, so any manual overrides no
      // longer line up with it -- clear them rather than let them drift onto
      // points the user never clicked.
      this.setState({deadStones, estimateOverrides: {}})
    } else if (this.state.mode === 'find') {
      if (button !== 0) return

      if (helper.vertexEquals(this.state.findVertex || [-1, -1], vertex)) {
        this.setState({findVertex: null})
      } else {
        this.setState({findVertex: vertex})
        this.findMove(1, {vertex, text: this.state.findText})
      }
    } else if (this.state.mode === 'guess') {
      if (button !== 0) return

      let nextNode = tree.navigate(treePosition, 1, gameCurrents[gameIndex])
      if (
        nextNode == null ||
        (nextNode.data.B == null && nextNode.data.W == null)
      ) {
        return this.setMode('play')
      }

      let nextVertex = sgf.parseVertex(
        nextNode.data[nextNode.data.B != null ? 'B' : 'W'][0],
      )
      let board = gametree.getBoard(tree, treePosition)
      if (!board.has(nextVertex)) {
        return this.setMode('play')
      }

      if (helper.vertexEquals(vertex, nextVertex)) {
        this.makeMove(vertex, {player: nextNode.data.B != null ? 1 : -1})
      } else {
        if (
          board.get(vertex) !== 0 ||
          this.state.blockedGuesses.some((v) => helper.vertexEquals(v, vertex))
        )
          return

        let blocked = []
        let [, i] = vertex
          .map((x, i) => Math.abs(x - nextVertex[i]))
          .reduce(
            ([max, i], x, j) => (x > max ? [x, j] : [max, i]),
            [-Infinity, -1],
          )

        for (let x = 0; x < board.width; x++) {
          for (let y = 0; y < board.height; y++) {
            let z = i === 0 ? x : y
            if (Math.abs(z - vertex[i]) < Math.abs(z - nextVertex[i]))
              blocked.push([x, y])
          }
        }

        let {blockedGuesses} = this.state
        blockedGuesses.push(...blocked)
        this.setState({blockedGuesses})
      }
    }

    this.events.emit('vertexClick')
  }

  async makeMove(vertex, {player = null, generateEngineMove = false} = {}) {
    if (this.aiMatchController.isActive()) return this._notifyAiMatchLocked()
    if (!['play', 'autoplay', 'guess'].includes(this.state.mode)) {
      this.closeDrawer()
      this.setMode('play')
    }

    let t = i18n.context('sabaki.play')
    let {gameTrees, gameIndex, treePosition} = this.state
    let tree = gameTrees[gameIndex]
    let node = tree.get(treePosition)
    let board = gametree.getBoard(tree, treePosition)

    if (!player) player = this.getPlayer(treePosition)
    if (typeof vertex == 'string') vertex = board.parseVertex(vertex)

    let {pass, overwrite, capturing, suicide} = board.analyzeMove(
      player,
      vertex,
    )
    if (!pass && overwrite) return

    let prev = tree.get(node.parentId)
    let color = player > 0 ? 'B' : 'W'
    let ko = false

    if (!pass) {
      if (prev != null && setting.get('game.show_ko_warning')) {
        let nextBoard = board.makeMove(player, vertex)
        let prevBoard = gametree.getBoard(tree, prev.id)

        ko = helper.equals(prevBoard.signMap, nextBoard.signMap)

        if (ko) {
          let answer = await dialog.showMessageBox(
            t(
              [
                'You are about to play a move which repeats a previous board position.',
                'This is invalid in some rulesets.',
              ].join('\n'),
            ),
            'info',
            [t('Play Anyway'), t("Don't Play")],
            1,
          )
          if (answer !== 0) return
        }
      }

      if (suicide && setting.get('game.show_suicide_warning')) {
        let answer = await dialog.showMessageBox(
          t(
            [
              'You are about to play a suicide move.',
              'This is invalid in some rulesets.',
            ].join('\n'),
          ),
          'info',
          [t('Play Anyway'), t("Don't Play")],
          1,
        )
        if (answer !== 0) return
      }
    }

    // Update data

    let nextTreePosition
    let newTree = tree.mutate((draft) => {
      nextTreePosition = draft.appendNode(treePosition, {
        [color]: [sgf.stringifyVertex(vertex)],
      })
    })

    let createNode = tree.get(nextTreePosition) == null

    this.setCurrentTreePosition(newTree, nextTreePosition)

    // Play sounds

    if (!pass) {
      sound.playPachi()
      if (capturing || suicide) sound.playCapture()
    } else {
      sound.playPass()
    }

    // Enter scoring mode after two consecutive passes

    let enterScoring = false

    if (pass && createNode && prev != null) {
      let prevColor = color === 'B' ? 'W' : 'B'
      let prevPass =
        node.data[prevColor] != null && node.data[prevColor][0] === ''

      if (prevPass) {
        enterScoring = true
        this.setMode('scoring')
      }
    }

    // Emit event

    this.events.emit('moveMake', {pass, capturing, suicide, ko, enterScoring})

    // Generate move

    if (generateEngineMove && !enterScoring) {
      this.generateMove(
        player > 0
          ? this.state.whiteEngineSyncerId
          : this.state.blackEngineSyncerId,
        nextTreePosition,
      )
    }
  }

  makePass() {
    // Let an attached engine respond to the pass, as it does for a board click,
    // unless an engine-vs-engine game is already driving moves.
    this.makeMove([-1, -1], {
      generateEngineMove: this.state.engineGameOngoing == null,
    })
  }

  makeResign({player = null} = {}) {
    let {gameTrees, gameIndex, treePosition} = this.state
    let {currentPlayer} = this.inferredState
    if (player == null) player = currentPlayer
    let color = player > 0 ? 'W' : 'B'
    let tree = gameTrees[gameIndex]

    let newTree = tree.mutate((draft) => {
      draft.updateProperty(draft.root.id, 'RE', [`${color}+Resign`])
    })

    // Commit the result first so the pass below builds on the tree carrying RE
    // (setState is synchronous).
    this.setCurrentTreePosition(newTree, treePosition)

    this.makeMainVariation(treePosition)
    this.makeMove([-1, -1], {player})

    this.events.emit('resign', {player})
  }

  useTool(tool, vertex, argument = null) {
    if (this.aiMatchController.isActive()) return this._notifyAiMatchLocked()
    let {gameTrees, gameIndex, treePosition} = this.state
    let {currentPlayer} = this.inferredState
    let tree = gameTrees[gameIndex]
    let board = gametree.getBoard(tree, treePosition)
    let node = tree.get(treePosition)

    if (typeof vertex == 'string') {
      vertex = board.parseVertex(vertex)
    }

    let data = {
      cross: 'MA',
      triangle: 'TR',
      circle: 'CR',
      square: 'SQ',
      number: 'LB',
      label: 'LB',
    }

    let newTree = tree.mutate((draft) => {
      if (['stone_-1', 'stone_1'].includes(tool)) {
        if (
          node.data.B != null ||
          node.data.W != null ||
          node.children.length > 0
        ) {
          // New child needed

          let id = draft.appendNode(treePosition, {
            PL: currentPlayer > 0 ? ['B'] : ['W'],
          })
          node = draft.get(id)
        }

        let sign = tool === 'stone_1' ? 1 : -1
        let oldSign = board.get(vertex)
        let properties = ['AW', 'AE', 'AB']
        let point = sgf.stringifyVertex(vertex)

        for (let prop of properties) {
          if (node.data[prop] == null) continue

          // Resolve compressed lists

          if (node.data[prop].some((x) => x.includes(':'))) {
            draft.updateProperty(
              node.id,
              prop,
              node.data[prop]
                .map((value) =>
                  sgf.parseCompressedVertices(value).map(sgf.stringifyVertex),
                )
                .flat(),
            )
          }

          // Remove residue

          draft.removeFromProperty(node.id, prop, point)
        }

        let prop = oldSign !== sign ? properties[sign + 1] : 'AE'
        draft.addToProperty(node.id, prop, point)
      } else if (['line', 'arrow'].includes(tool)) {
        let endVertex = argument
        if (!endVertex || helper.vertexEquals(vertex, endVertex)) return

        let lineColor = normalizeLineColor(this.state.lineColor)

        // Look for an existing line on the same segment. Drawing over a line of
        // the same colour removes it; drawing over one in another colour just
        // recolours it, so colours can be changed without erasing first.

        let index = board.lines.findIndex((x) =>
          helper.equals([x.v1, x.v2], [vertex, endVertex]),
        )

        if (index === -1) {
          index = board.lines.findIndex((x) =>
            helper.equals([x.v1, x.v2], [endVertex, vertex]),
          )

          if (
            index >= 0 &&
            tool !== 'line' &&
            board.lines[index].type === 'arrow'
          ) {
            // Do not delete after all
            index = -1
          }
        }

        // Mutate board first, then apply changes to actual game tree

        if (index >= 0) {
          let existing = board.lines[index]

          if (normalizeLineColor(existing.color) === lineColor) {
            board.lines.splice(index, 1)
          } else {
            board.lines[index] = {...existing, color: lineColor}
          }
        } else {
          board.lines.push({
            v1: vertex,
            v2: endVertex,
            type: tool,
            color: lineColor,
          })
        }

        writeLineProperties(draft, node.id, board.lines)
      } else if (tool === 'dim') {
        let endVertex = argument
        if (!endVertex) return

        // The dragged rectangle becomes one compressed DD range. Ranges already
        // in effect here (including ones inherited from ancestors) are kept.
        // Drawing it in the same colour removes it; drawing it in another colour
        // recolours it, exactly like lines and arrows behave.

        let color = normalizeLineColor(this.state.dimColor)
        let range = toDimRange(vertex, endVertex)
        let {ranges, colors} = applyDimRectangle(
          board.dimmedRanges || [],
          board.dimmedColors || {},
          range,
          color,
        )

        board.dimmedRanges = ranges
        board.dimmedColors = colors
        board.dimmed = toDimEntries(ranges, colors)

        // DD is inherited, so what matters is whether the parent *effectively*
        // dims anything -- it may inherit it from further up.
        let parentBoard =
          node.parentId == null ? null : gametree.getBoard(tree, node.parentId)
        let parentDims =
          parentBoard != null && (parentBoard.dimmedRanges || []).length > 0

        writeDimProperties(draft, node, parentDims, ranges, colors)
      } else {
        // Mutate board first, then apply changes to actual game tree

        let [x, y] = vertex

        if (tool === 'number') {
          if (
            board.markers[y][x] != null &&
            board.markers[y][x].type === 'label'
          ) {
            board.markers[y][x] = null
          } else {
            let number =
              node.data.LB == null
                ? 1
                : node.data.LB.map((x) => parseFloat(x.slice(3)))
                    .filter((x) => !isNaN(x))
                    .sort((a, b) => a - b)
                    .filter((x, i, arr) => i === 0 || x !== arr[i - 1])
                    .concat([null])
                    .findIndex((x, i) => i + 1 !== x) + 1

            argument = number.toString()
            board.markers[y][x] = {type: tool, label: number.toString()}
          }
        } else if (tool === 'label') {
          let label = argument

          if (
            (label != null && label.trim() === '') ||
            (label == null &&
              board.markers[y][x] != null &&
              board.markers[y][x].type === 'label')
          ) {
            board.markers[y][x] = null
          } else {
            if (label == null) {
              let alpha = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'
              let letterIndex = Math.max(
                node.data.LB == null
                  ? 0
                  : node.data.LB.filter((x) => x.length === 4)
                      .map((x) => alpha.indexOf(x[3]))
                      .filter((x) => x >= 0)
                      .sort((a, b) => a - b)
                      .filter((x, i, arr) => i === 0 || x !== arr[i - 1])
                      .concat([null])
                      .findIndex((x, i) => i !== x),
                node.data.L == null ? 0 : node.data.L.length,
              )

              label = alpha[Math.min(letterIndex, alpha.length - 1)]
              argument = label
            }

            board.markers[y][x] = {type: tool, label}
          }
        } else {
          if (
            board.markers[y][x] != null &&
            board.markers[y][x].type === tool
          ) {
            board.markers[y][x] = null
          } else {
            board.markers[y][x] = {type: tool}
          }
        }

        draft.removeProperty(node.id, 'L')
        for (let id in data) draft.removeProperty(node.id, data[id])

        // Now apply changes to game tree

        for (let x = 0; x < board.width; x++) {
          for (let y = 0; y < board.height; y++) {
            let v = [x, y]
            if (board.markers[y][x] == null) continue

            let prop = data[board.markers[y][x].type]
            let value = sgf.stringifyVertex(v)
            if (prop === 'LB') value += ':' + board.markers[y][x].label

            draft.addToProperty(node.id, prop, value)
          }
        }
      }
    })

    this.setCurrentTreePosition(newTree, node.id)

    this.events.emit('toolUse', {tool, vertex, argument})
  }

  // Right-clicking with the line, arrow or dim tool removes an existing mark
  // instead of starting a new one. Where several marks of the same tool meet at
  // the clicked vertex, the click's position inside the cell picks the one that
  // was pointed at (see src/modules/hittest.js). For dimmed areas the newest
  // rectangle containing the vertex is the one on top, so that one goes.
  eraseMarkup(tool, vertex, cellOffset = null) {
    let {gameTrees, gameIndex, treePosition} = this.state
    let tree = gameTrees[gameIndex]
    let board = gametree.getBoard(tree, treePosition)
    let node = tree.get(treePosition)

    if (tool === 'dim') {
      let ranges = [...(board.dimmedRanges || [])]
      let colors = {...board.dimmedColors}
      let index = findDimRangeAt(ranges, vertex)

      if (index === -1) return

      let [range] = ranges.splice(index, 1)
      delete colors[range]

      board.dimmedRanges = ranges
      board.dimmedColors = colors
      board.dimmed = toDimEntries(ranges, colors)

      // DD is inherited, so what matters is whether the parent *effectively*
      // dims anything -- it may inherit it from further up.
      let parentBoard =
        node.parentId == null ? null : gametree.getBoard(tree, node.parentId)
      let parentDims =
        parentBoard != null && (parentBoard.dimmedRanges || []).length > 0
      let newTree = tree.mutate((draft) =>
        writeDimProperties(draft, node, parentDims, ranges, colors),
      )

      this.setCurrentTreePosition(newTree, node.id)
      return
    }

    let touches = (x) =>
      helper.vertexEquals(x.v1, vertex) || helper.vertexEquals(x.v2, vertex)
    let candidates = board.lines.filter((x) => x.type === tool && touches(x))

    if (candidates.length === 0) return

    // Several marks can meet at one vertex; where the click landed inside the
    // cell tells us which one was meant. Nothing to disambiguate => nothing
    // to delete.
    let picked = pickSegmentAt(candidates, vertex, cellOffset)

    if (picked === -1) return

    let target = candidates[picked]
    let lines = board.lines.filter((x) => x !== target)
    board.lines = lines

    let newTree = tree.mutate((draft) =>
      writeLineProperties(draft, node.id, lines),
    )

    this.setCurrentTreePosition(newTree, node.id)
  }

  // Navigation

  setCurrentTreePosition(tree, treePosition, {clearCache = false} = {}) {
    // While a match is live the match controller is the only writer of the
    // game tree. Host.commit() and Host.finishMatch() set the internal flag
    // around their own synchronous updates.
    if (
      this.aiMatchController != null &&
      this.aiMatchController.isActive() &&
      !this._aiMatchInternalTreeChange
    )
      return this._notifyAiMatchLocked()

    if (clearCache) gametree.clearBoardCache()

    let navigated = treePosition !== this.state.treePosition

    if (['scoring', 'estimator'].includes(this.state.mode) && navigated) {
      this.setState({mode: 'play'})
    }

    let {gameTrees, gameCurrents, blockedGuesses} = this.state
    let gameIndex = gameTrees.findIndex((t) => t.root.id === tree.root.id)
    let currents = gameCurrents[gameIndex]

    let n = tree.get(treePosition)
    while (n.parentId != null) {
      // Update currents

      currents[n.parentId] = n.id
      n = tree.get(n.parentId)
    }

    let prevGameIndex = this.state.gameIndex
    let prevTreePosition = this.state.treePosition

    // Switched to another game in the collection: its own RU decides the
    // scoring method again, so forget any hand-picked one.
    if (gameIndex !== prevGameIndex) this.scoringMethodOverride = null

    this.setState({
      playVariation: null,
      blockedGuesses: navigated ? [] : blockedGuesses,
      gameTrees: gameTrees.map((t, i) => (i !== gameIndex ? t : tree)),
      gameIndex,
      treePosition,
    })

    this.recordHistory({prevGameIndex, prevTreePosition})

    if (navigated) this.events.emit('navigate')

    // Continuous analysis

    let syncer = this.inferredState.analyzingEngineSyncer

    if (
      syncer != null &&
      navigated &&
      (this.state.engineGameOngoing == null ||
        ![
          this.state.blackEngineSyncerId,
          this.state.whiteEngineSyncerId,
        ].includes(this.state.analyzingEngineSyncerId))
    ) {
      clearTimeout(this.continuousAnalysisId)

      this.continuousAnalysisId = setTimeout(() => {
        this.analyzeMove(treePosition)
      }, setting.get('game.navigation_analysis_delay'))
    }
  }

  goStep(step) {
    let {gameTrees, gameIndex, gameCurrents, treePosition} = this.state
    let tree = gameTrees[gameIndex]
    let node = tree.navigate(treePosition, step, gameCurrents[gameIndex])
    if (node != null) this.setCurrentTreePosition(tree, node.id)
  }

  goToMoveNumber(number) {
    number = +number

    if (isNaN(number)) return
    if (number < 0) number = 0

    let {gameTrees, gameIndex, gameCurrents} = this.state
    let tree = gameTrees[gameIndex]
    let node = tree.navigate(
      tree.root.id,
      Math.round(number),
      gameCurrents[gameIndex],
    )

    if (node != null) this.setCurrentTreePosition(tree, node.id)
    else this.goToEnd()
  }

  goToNextFork() {
    let {gameTrees, gameIndex, gameCurrents, treePosition} = this.state
    let tree = gameTrees[gameIndex]
    let next = tree.navigate(treePosition, 1, gameCurrents[gameIndex])
    if (next == null) return
    let sequence = [...tree.getSequence(next.id)]

    this.setCurrentTreePosition(tree, sequence.slice(-1)[0].id)
  }

  goToPreviousFork() {
    let {gameTrees, gameIndex, gameCurrents, treePosition} = this.state
    let tree = gameTrees[gameIndex]
    let node = tree.get(treePosition)
    let prev = tree.get(node.parentId)
    if (prev == null) return
    let newTreePosition = tree.root.id

    for (let node of tree.listNodesVertically(
      prev.id,
      -1,
      gameCurrents[gameIndex],
    )) {
      if (node.children.length > 1) {
        newTreePosition = node.id
        break
      }
    }

    this.setCurrentTreePosition(tree, newTreePosition)
  }

  goToComment(step) {
    let {gameTrees, gameIndex, gameCurrents, treePosition} = this.state
    let tree = gameTrees[gameIndex]
    let commentProps = setting.get('sgf.comment_properties')
    let newTreePosition = null

    for (let node of tree.listNodesVertically(
      treePosition,
      step,
      gameCurrents[gameIndex],
    )) {
      if (
        node.id !== treePosition &&
        commentProps.some((prop) => node.data[prop] != null)
      ) {
        newTreePosition = node.id
        break
      }
    }

    if (newTreePosition != null)
      this.setCurrentTreePosition(tree, newTreePosition)
  }

  goToBeginning() {
    let {gameTrees, gameIndex} = this.state
    let tree = gameTrees[gameIndex]

    this.setCurrentTreePosition(tree, tree.root.id)
  }

  goToEnd() {
    let {gameTrees, gameIndex, gameCurrents} = this.state
    let tree = gameTrees[gameIndex]
    let [node] = [...tree.listCurrentNodes(gameCurrents[gameIndex])].slice(-1)

    this.setCurrentTreePosition(tree, node.id)
  }

  goToSiblingVariation(step) {
    let {gameTrees, gameIndex, treePosition} = this.state
    let tree = gameTrees[gameIndex]
    let section = [...tree.getSection(tree.getLevel(treePosition))]
    let index = section.findIndex((node) => node.id === treePosition)
    let newIndex =
      (((step + index) % section.length) + section.length) % section.length

    this.setCurrentTreePosition(tree, section[newIndex].id)
  }

  changeDownstreamVariation(step) {
    // redirects gameCurrents[gameIndex] to a new stream
    let {gameTrees, gameIndex, gameCurrents, treePosition} = this.state
    let tree = gameTrees[gameIndex]
    let currents = gameCurrents[gameIndex]

    let chIdx = [-1, 0] // for + changes
    if (step < 0) {
      chIdx = [0, -1] // for - changes
    }

    // find the lowest fork node which does not point to the last child
    let sequence = [...tree.getSequence(treePosition)]
    let node = sequence.slice(-1)[0]
    let next = tree.navigate(node.id, 1, currents)
    if (next == null) return
    let lowestFork = node
    while (next != null) {
      if (next.id != node.children.slice(chIdx[0])[0].id) {
        lowestFork = node
      }
      sequence = [...tree.getSequence(next.id)]
      node = sequence.slice(-1)[0]
      next = tree.navigate(node.id, 1, currents)
    }

    // increment the currents for the lowest fork node
    next = tree.navigate(lowestFork.id, 1, currents)
    let idx = lowestFork.children.findIndex((ch) => ch.id == next.id)
    let ch_len = lowestFork.children.length
    idx = (((idx + step) % ch_len) + ch_len) % ch_len // force idx >= 0 :eyeroll:
    currents[lowestFork.id] = lowestFork.children[idx].id

    next = tree.navigate(lowestFork.id, 1, currents) //using new currents

    // then zero the downstream currents.
    while (next.id != null) {
      sequence = [...tree.getSequence(next.id)]
      node = sequence.slice(-1)[0]
      if (node.children.length > 0) {
        currents[node.id] = node.children.slice(chIdx[1])[0].id
        next = tree.navigate(node.id, 1, currents)
      } else {
        break
      }
    }
  }

  goToMainVariation() {
    let {gameTrees, gameIndex, gameCurrents, treePosition} = this.state
    let tree = gameTrees[gameIndex]

    gameCurrents[gameIndex] = {}
    this.setState({gameCurrents})

    if (tree.onMainLine(treePosition)) {
      this.setCurrentTreePosition(tree, treePosition)
    } else {
      let id = treePosition
      while (!tree.onMainLine(id)) {
        id = tree.get(id).parentId
      }

      this.setCurrentTreePosition(tree, id)
    }
  }

  goToSiblingGame(step) {
    let {gameTrees, gameIndex} = this.state
    let newIndex = Math.max(0, Math.min(gameTrees.length - 1, gameIndex + step))

    this.closeDrawer()
    this.setCurrentTreePosition(
      gameTrees[newIndex],
      gameTrees[newIndex].root.id,
    )
  }

  startAutoscrolling(step) {
    if (this.autoscrollId != null) return

    let first = true
    let maxDelay = setting.get('autoscroll.max_interval')
    let minDelay = setting.get('autoscroll.min_interval')
    let diff = setting.get('autoscroll.diff')

    let scroll = (delay = null) => {
      this.goStep(step)

      clearTimeout(this.autoscrollId)
      this.autoscrollId = setTimeout(() => {
        scroll(first ? maxDelay : Math.max(minDelay, delay - diff))
        first = false
      }, delay)
    }

    scroll(400)
  }

  stopAutoscrolling() {
    clearTimeout(this.autoscrollId)
    this.autoscrollId = null
  }

  // Engine Management

  handleCommandSent({syncer, command, subscribe, getResponse}) {
    let t = i18n.context('sabaki.engine')
    let entry = {name: syncer.engine.name, command, waiting: true}
    let maxLength = setting.get('console.max_history_count')

    this.setState(({consoleLog}) => {
      let newLog = consoleLog.slice(
        Math.max(consoleLog.length - maxLength + 1, 0),
      )
      newLog.push(entry)

      return {consoleLog: newLog}
    })

    let updateEntry = (update) => {
      Object.assign(entry, update)
      this.setState(({consoleLog}) => ({consoleLog}))
    }

    subscribe(({line, response, end}) => {
      updateEntry({
        response,
        waiting: !end,
      })

      gtplogger.write({
        type: 'stdout',
        message: line,
        engine: syncer.engine.name,
      })
    })

    getResponse().catch((_) => {
      gtplogger.write({
        type: 'meta',
        message: 'Connection Failed',
        engine: syncer.engine.name,
      })

      updateEntry({
        response: {
          internal: true,
          content: h('img', {
            class: 'icon',
            src: './node_modules/@primer/octicons/build/svg/alert-16.svg',
            alt: t('Connection Failed'),
            title: t('Connection Failed'),
          }),
        },
        waiting: false,
      })
    })
  }

  attachEngines(engines) {
    let attaching = []
    let getEngineName = (name) => {
      let counter = 1
      let getName = () => (counter === 1 ? name : `${name} ${counter}`)
      let hasName = (syncer) => syncer.engine.name === getName()

      while (
        attaching.some(hasName) ||
        this.state.attachedEngineSyncers.some(hasName)
      ) {
        counter++
      }

      return getName()
    }

    for (let engine of engines) {
      engine = {...engine, name: getEngineName(engine.name)}

      let syncer = new EngineSyncer(engine)

      syncer.on('analysis-update', () => {
        if (this.state.analyzingEngineSyncerId === syncer.id) {
          // Update analysis info

          this.setState({
            analysis: syncer.analysis,
            analysisTreePosition: syncer.treePosition,
          })

          if (syncer.analysis != null && syncer.treePosition != null) {
            let tree = this.state.gameTrees[this.state.gameIndex]
            let {sign, winrate, scoreLead} = syncer.analysis
            if (sign < 0) {
              winrate = 100 - winrate
              scoreLead = -scoreLead
            }

            let newTree = tree.mutate((draft) => {
              draft.updateProperty(syncer.treePosition, 'SBKV', [
                (Math.round(winrate * 100) / 100).toString(),
              ])
              if (isFinite(scoreLead)) {
                draft.updateProperty(syncer.treePosition, 'SBKS', [
                  (Math.round(scoreLead * 100) / 100).toString(),
                ])
              }
            })

            this.setCurrentTreePosition(newTree, this.state.treePosition)
          }
        }
      })

      syncer.controller.on('command-sent', (evt) => {
        gtplogger.write({
          type: 'stdin',
          message: gtp.Command.toString(evt.command),
          engine: engine.name,
        })

        this.handleCommandSent({syncer, ...evt})
      })

      syncer.controller.on('stderr', ({content}) => {
        gtplogger.write({
          type: 'stderr',
          message: content,
          engine: engine.name,
        })

        this.setState(({consoleLog}) => {
          let lastIndex = consoleLog.length - 1
          let lastEntry = consoleLog[lastIndex]

          if (
            lastEntry != null &&
            lastEntry.name === engine.name &&
            lastEntry.command == null &&
            lastEntry.response != null &&
            lastEntry.response.internal &&
            typeof lastEntry.response.content === 'string'
          ) {
            lastEntry.response = {
              ...lastEntry.response,
              content: `${lastEntry.response.content}\n${content}`,
            }

            return {consoleLog}
          } else {
            return {
              consoleLog: [
                ...consoleLog,
                {
                  name: engine.name,
                  command: null,
                  response: {content, internal: true},
                },
              ],
            }
          }
        })
      })

      syncer.controller.on('started', () => {
        gtplogger.write({
          type: 'meta',
          message: 'Engine Started',
          engine: engine.name,
        })
      })

      syncer.controller.on('stopped', () => {
        gtplogger.write({
          type: 'meta',
          message: 'Engine Stopped',
          engine: engine.name,
        })
      })

      syncer.controller.start()

      attaching.push(syncer)
    }

    this.setState(({attachedEngineSyncers}) => ({
      attachedEngineSyncers: [...attachedEngineSyncers, ...attaching],
    }))

    return attaching
  }

  async detachEngines(syncerIds) {
    let detachEngineSyncers = this.state.attachedEngineSyncers.filter(
      (syncer) => syncerIds.includes(syncer.id),
    )

    // Detaching an engine that is playing the live AI match stops the match
    // first. Detaching any other engine must not disturb the match.
    let activeIds = [
      this.state.blackEngineSyncerId,
      this.state.whiteEngineSyncerId,
    ]
    if (
      this.aiMatchController.isActive() &&
      detachEngineSyncers.some((syncer) => activeIds.includes(syncer.id))
    ) {
      await this.stopEngineGame()
    }

    await Promise.all(
      detachEngineSyncers.map(async (syncer) => {
        await syncer.stop()
        this.aiMatchHost.ownedSyncerIds.delete(syncer.id)

        let unset = (syncerId) => (syncerId === syncer.id ? null : syncerId)

        if (this.lastAnalyzingEngineSyncerId === syncer.id) {
          this.lastAnalyzingEngineSyncerId = null
        }

        this.setState((state) => ({
          attachedEngineSyncers: state.attachedEngineSyncers.filter(
            (s) => s.id !== syncer.id,
          ),
          blackEngineSyncerId: unset(state.blackEngineSyncerId),
          whiteEngineSyncerId: unset(state.whiteEngineSyncerId),
          analyzingEngineSyncerId: unset(state.analyzingEngineSyncerId),
        }))
      }),
    )
  }

  async syncEngine(syncerId, treePosition) {
    let syncer = this.state.attachedEngineSyncers.find(
      (syncer) => syncer.id === syncerId,
    )

    if (syncer != null) {
      try {
        await syncer.sync(this.inferredState.gameTree, treePosition)
        return true
      } catch (err) {
        await dialog.showMessageBox(err.message, 'error')
      }
    }

    return false
  }

  async generateMove(syncerId, treePosition, {commit = () => true} = {}) {
    // The AI match owns its engines while a match is live; a one-off
    // "generate move" would collide with its genmove queue.
    if (this.aiMatchController.isActive()) return
    let t = i18n.context('sabaki.engine')
    let sign = this.getPlayer(treePosition)
    let color = sign > 0 ? 'B' : 'W'
    let syncer = this.state.attachedEngineSyncers.find(
      (syncer) => syncer.id === syncerId,
    )
    if (syncer == null) return

    let synced = await this.syncEngine(syncerId, treePosition)
    if (!synced) return

    let {gameTree: tree, board} = this.inferredState
    let coord
    try {
      let commandName =
        setting
          .get('engines.gemove_analyze_commands')
          .find((x) => syncer.commands.includes(x)) || 'genmove'

      if (commandName === 'genmove') {
        let response = await syncer.queueCommand({
          name: commandName,
          args: [color],
        })

        if (response == null || response.error) throw new Error()

        coord = response.content
      } else {
        let interval = setting.get('board.analysis_interval').toString()

        coord = await new Promise(async (resolve) => {
          await syncer.queueCommand(
            {name: commandName, args: [color, interval]},
            ({line}) => {
              if (!line.startsWith('play ')) return
              resolve(line.slice('play '.length))
            },
          )

          resolve()
        })
      }
    } catch (err) {
      await dialog.showMessageBox(
        t((p) => `${p.engine} has failed to generate a move.`, {
          engine: syncer.engine.name,
        }),
        'error',
      )
    }

    if (coord == null) return
    coord = coord.toLowerCase().trim()

    if (coord === 'resign') {
      await dialog.showMessageBox(
        t((p) => `${p.engine} has resigned.`, {
          engine: syncer.engine.name,
        }),
        'info',
      )
    }

    let vertex = ['resign', 'pass'].includes(coord)
      ? [-1, -1]
      : board.parseVertex(coord)
    let currentTree = this.inferredState.gameTree
    let currentTreePosition = this.state.treePosition
    let positionMoved =
      currentTree.root.id !== tree.root.id ||
      currentTreePosition !== treePosition
    let resign = coord === 'resign'
    let {pass, capturing, suicide} = board.analyzeMove(sign, vertex)

    let newTreePosition
    let newTree = currentTree.mutate((draft) => {
      newTreePosition = draft.appendNode(treePosition, {
        [color]: [sgf.stringifyVertex(vertex)],
      })

      if (coord === 'resign') {
        draft.updateProperty(draft.root.id, 'RE', [
          `${sign > 0 ? 'W' : 'B'}+Resign`,
        ])

        let id2 = treePosition
        while (id2 != null) {
          draft.shiftNode(id2, 'main')
          id2 = draft.get(id2).parentId
        }
      }
    })

    if (newTreePosition == null || !commit()) return

    if (pass) {
      sound.playPass()
    } else {
      sound.playPachi()
      if (capturing || suicide) sound.playCapture()
    }

    this.setCurrentTreePosition(
      newTree,
      !positionMoved ? newTreePosition : currentTreePosition,
    )

    syncer.treePosition = newTreePosition

    return {
      tree: newTree,
      treePosition: newTreePosition,
      resign,
      pass,
    }
  }

  // AI vs. AI match ------------------------------------------------------

  _notifyAiMatchLocked() {
    this.flashInfoOverlay(
      i18n.t(
        'sabaki.engine',
        'The AI match is in progress. Pause and stop it before editing or navigating.',
      ),
    )
  }

  syncAiMatchState() {
    let snapshot = this.aiMatchController.snapshot()
    let active = snapshot.active

    this.setState({
      aiMatch: snapshot,
      engineGameOngoing: active ? `ai-match-${snapshot.sessionId}` : null,
    })

    return snapshot
  }

  handleAiMatchEnd(snapshot) {
    if (this.state.mode === 'aimatch') this.setMode('play')

    let summary =
      snapshot.result != null
        ? snapshot.result
        : snapshot.endReason === 'stopped'
          ? i18n.t('sabaki.engine', 'stopped')
          : i18n.t('sabaki.engine', 'no result')

    this.flashInfoOverlay(
      i18n.t((p) => `AI match finished: ${p.result}`, {result: summary}),
    )

    if (this.state.openDrawer !== 'aimatch') this.openDrawer('aimatch')

    if (snapshot.endReason === 'error') {
      dialog.showMessageBox(
        i18n.t(
          (p) => `The AI match could not be completed: ${p.detail}`,
          {detail: snapshot.detail || ''},
        ),
        'error',
      )
    }
  }

  getDefaultAiMatchSetup() {
    return defaultAiMatchSetup()
  }

  getAiMatchSetup() {
    return {...defaultAiMatchSetup(), ...(setting.get('aimatch.setup') || {})}
  }

  saveAiMatchSetup(setup = {}) {
    let merged = {...this.getAiMatchSetup(), ...setup}
    let clean = {}

    for (let key of Object.keys(defaultAiMatchSetup()))
      clean[key] = merged[key] === undefined ? null : merged[key]

    setting.set('aimatch.setup', clean)
    this.setState({aiMatchSetup: clean})

    return clean
  }

  buildAiMatchOptionsFromSetup(setup) {
    let engines = setting.get('engines.list') || []
    let findEngine = (path, name) => {
      if (path == null) return null

      return (
        engines.find(
          (engine) =>
            engine.path === path && (name == null || engine.name === name),
        ) ||
        engines.find((engine) => engine.path === path) ||
        null
      )
    }
    let blackDef = findEngine(setup.blackEnginePath, setup.blackEngineName)
    let whiteDef = findEngine(setup.whiteEnginePath, setup.whiteEngineName)

    if (blackDef == null || whiteDef == null) {
      let error = new Error(
        i18n.t(
          'sabaki.engine',
          'Choose a Black engine and a White engine first. If the list is empty, add engines under Preferences → Engines.',
        ),
      )
      error.code = 'AI_MATCH_NO_ENGINE'
      throw error
    }

    let toMs = (seconds, fallback) => {
      let value = Number(seconds)
      return Number.isFinite(value) && value >= 0
        ? Math.round(value * 1000)
        : fallback
    }
    let optional = (value) =>
      value == null || value === '' ? null : value

    return {
      boardSize: setup.boardSize,
      komi: setup.komi,
      rules: setup.rules,
      moveTimeoutMs: toMs(setup.moveTimeoutSec, AI_MATCH_DEFAULTS.moveTimeoutMs),
      abortGraceMs: 1500,
      maxRetries: 1,
      black: {
        engineName: blackDef.name || 'Black engine',
        timeSec: optional(setup.blackTimeSec),
        maxVisits: optional(setup.blackMaxVisits),
        engine: {kind: 'configured', config: blackDef},
      },
      white: {
        engineName: whiteDef.name || 'White engine',
        timeSec: optional(setup.whiteTimeSec),
        maxVisits: optional(setup.whiteMaxVisits),
        engine: {kind: 'configured', config: whiteDef},
      },
    }
  }

  async startAiMatchFromSetup(setup = null) {
    if (this.aiMatchController.isActive()) return

    let saved = this.saveAiMatchSetup(
      setup == null ? this.getAiMatchSetup() : setup,
    )
    let options

    try {
      options = this.buildAiMatchOptionsFromSetup(saved)
    } catch (error) {
      await dialog.showMessageBox(error.message, 'info')
      return
    }

    if (!(await this.askForSave())) return

    return await this.startAiMatch(options, {dedicated: true})
  }

  async startAiMatch(options, context = {}) {
    if (this.aiMatchController.isActive()) return

    try {
      return await this.aiMatchController.start(options, context)
    } catch (error) {
      await dialog.showMessageBox(error.message || String(error), 'error')
      return null
    }
  }

  pauseAiMatch() {
    return this.aiMatchController.pause()
  }

  resumeAiMatch() {
    return this.aiMatchController.resume()
  }

  async stopAiMatch() {
    return await this.aiMatchController.stop()
  }

  resetAiMatch() {
    if (this.aiMatchController.isActive()) return false
    this.aiMatchController.reset()
    this.syncAiMatchState()
    return true
  }

  // Starts an engine-vs-engine game from the current position using the
  // engines already assigned to Black and White. Kept for the existing F5 /
  // scripted workflow; the full setup UI goes through startAiMatchFromSetup().
  // Both paths run on the same match controller.
  async startEngineGame(treePosition = null) {
    let t = i18n.context('sabaki.engine')

    if (this.aiMatchController.isActive()) return

    let attachedEngineSyncers = this.state.attachedEngineSyncers

    if (attachedEngineSyncers.length === 0) {
      await dialog.showMessageBox(
        t('Please attach one or more engines first.'),
        'info',
      )
      return
    }

    this.setState((state) => ({
      blackEngineSyncerId:
        state.blackEngineSyncerId == null
          ? state.attachedEngineSyncers[0].id
          : state.blackEngineSyncerId,
      whiteEngineSyncerId:
        state.whiteEngineSyncerId == null
          ? state.attachedEngineSyncers[
              state.attachedEngineSyncers.length === 1 ? 0 : 1
            ].id
          : state.whiteEngineSyncerId,
    }))

    let black = this.state.attachedEngineSyncers.find(
      (syncer) => syncer.id === this.state.blackEngineSyncerId,
    )
    let white = this.state.attachedEngineSyncers.find(
      (syncer) => syncer.id === this.state.whiteEngineSyncerId,
    )

    if (black == null || white == null) {
      await dialog.showMessageBox(
        t('Please assign an engine to each player first.'),
        'info',
      )
      return
    }

    if (treePosition == null) treePosition = this.state.treePosition

    let tree = this.inferredState.gameTree
    if (tree == null || tree.get(treePosition) == null) return

    let size = Number(gametree.getRootProperty(tree, 'SZ', 19))

    if (!AI_MATCH_BOARD_SIZES.includes(size)) {
      await dialog.showMessageBox(
        t(
          (p) =>
            `Engine-vs-engine games are supported on 9×9, 13×13 and 19×19 boards (this game is ${p.size}×${p.size}).`,
          {size: gametree.getRootProperty(tree, 'SZ', '?')},
        ),
        'info',
      )
      return
    }

    let komi = Number(
      gametree.getRootProperty(tree, 'KM', setting.get('game.default_komi')),
    )
    if (!Number.isFinite(komi)) komi = 0

    let rootRules = gametree.getRootProperty(tree, 'RU', '')
    let rules =
      AI_MATCH_RULES.find((rule) =>
        String(rootRules).toLowerCase().includes(rule.toLowerCase()),
      ) || AI_MATCH_DEFAULTS.rules

    let options = {
      boardSize: size,
      komi,
      rules,
      moveTimeoutMs: AI_MATCH_DEFAULTS.moveTimeoutMs,
      abortGraceMs: 1500,
      maxRetries: 1,
      black: {
        engineName: black.engine.name || 'Black engine',
        timeSec: null,
        maxVisits: null,
        engine: {kind: 'syncer', id: black.id},
      },
      white: {
        engineName: white.engine.name || 'White engine',
        timeSec: null,
        maxVisits: null,
        engine: {kind: 'syncer', id: white.id},
      },
    }

    return await this.startAiMatch(options, {legacyPosition: treePosition})
  }

  async stopEngineGame(gameId = null) {
    if (!this.aiMatchController.isActive()) return
    await this.aiMatchController.stop()
  }

  async startStopEngineGame(treePosition = null) {
    if (this.aiMatchController.isActive()) {
      return await this.stopAiMatch()
    }

    // The old one-click toggle is now the entry point to the match panel,
    // where engines, board size, komi and rules can be chosen.
    this.openDrawer('aimatch')
  }

  async analyzeMove(treePosition) {
    let sign = this.getPlayer(treePosition)
    let color = sign > 0 ? 'B' : 'W'
    let syncer = this.inferredState.analyzingEngineSyncer
    if (syncer == null || syncer.suspended) return

    let synced = await this.syncEngine(syncer.id, treePosition)
    if (!synced) return

    let commandName = setting
      .get('engines.analyze_commands')
      .find((x) => syncer.commands.includes(x))
    if (commandName == null) return

    let interval = setting.get('board.analysis_interval').toString()

    try {
      syncer.queueCommand({
        name: commandName,
        args: [color, interval],
      })
    } catch (err) {}
  }

  async startAnalysis(syncerId) {
    if (this.state.analyzingEngineSyncerId === syncerId) return
    if (this.aiMatchController.isActive()) return this._notifyAiMatchLocked()

    let t = i18n.context('sabaki.engine')
    let syncer = this.state.attachedEngineSyncers.find(
      (syncer) => syncer.id === syncerId,
    )

    if (syncer == null) return

    if (
      setting
        .get('engines.analyze_commands')
        .every((command) => !syncer.commands.includes(command))
    ) {
      await dialog.showMessageBox(
        t('The selected engine does not support analysis.'),
        'warning',
      )
      return
    }

    this.lastAnalyzingEngineSyncerId = syncerId
    this.setState({analyzingEngineSyncerId: syncerId})

    if (
      !this.state.engineGameOngoing ||
      (this.state.blackEngineSyncerId !== syncerId &&
        this.state.whiteEngineSyncerId !== syncerId)
    ) {
      this.analyzeMove(this.state.treePosition)
    }
  }

  stopAnalysis() {
    let syncer = this.inferredState.analyzingEngineSyncer

    if (syncer != null) {
      syncer.sendAbort()
    }

    this.setState({
      analysis: null,
      analysisTreePosition: null,
      analyzingEngineSyncerId: null,
    })
  }

  // Find Methods

  async findPosition(step, condition) {
    if (isNaN(step)) step = 1
    else step = step >= 0 ? 1 : -1

    this.setBusy(true)
    await helper.wait(setting.get('find.delay'))

    let {gameTrees, gameIndex, treePosition} = this.state
    let tree = gameTrees[gameIndex]
    let node = tree.get(treePosition)

    function* listNodes() {
      let iterator = tree.listNodesHorizontally(treePosition, step)
      iterator.next()

      yield* iterator

      let node =
        step > 0
          ? tree.root
          : [...tree.getSection(tree.getHeight() - 1)].slice(-1)[0]

      yield* tree.listNodesHorizontally(node.id, step)
    }

    for (node of listNodes()) {
      if (node.id === treePosition || condition(node)) break
    }

    this.setCurrentTreePosition(tree, node.id)
    this.setBusy(false)
  }

  async findHotspot(step) {
    await this.findPosition(step, (node) => node.data.HO != null)
  }

  async findMove(step, {vertex = null, text = ''}) {
    if (vertex == null && text.trim() === '') return
    let point = vertex ? sgf.stringifyVertex(vertex) : null

    await this.findPosition(step, (node) => {
      let cond = (prop, value) =>
        node.data[prop] != null &&
        node.data[prop][0].toLowerCase().includes(value.toLowerCase())

      return (
        (!point || ['B', 'W'].some((x) => cond(x, point))) &&
        (!text || cond('C', text) || cond('N', text))
      )
    })
  }

  // View

  setBoardTransformation(transformation) {
    this.setState({
      boardTransformation: gobantransformer.normalize(transformation),
    })
  }

  pushBoardTransformation(transformation) {
    this.setState(({boardTransformation}) => ({
      boardTransformation: gobantransformer.normalize(
        boardTransformation + transformation,
      ),
    }))
  }

  // Node Actions

  getGameInfo() {
    return gametree.getGameInfo(this.inferredState.gameTree)
  }

  setGameInfo(data) {
    if (this.aiMatchController.isActive()) return this._notifyAiMatchLocked()
    let newTree = gametree.setGameInfo(this.inferredState.gameTree, data)

    if (data.size) {
      setting.set('game.default_board_size', data.size.join(':'))
    }

    if (data.komi && data.komi.toString() !== '') {
      setting.set('game.default_komi', isNaN(data.komi) ? 0 : +data.komi)
    }

    if (data.handicap && data.handicap.toString() !== '') {
      setting.set(
        'game.default_handicap',
        isNaN(data.handicap) ? 0 : +data.handicap,
      )
    }

    this.setCurrentTreePosition(newTree, this.state.treePosition)
  }

  getPlayer(treePosition) {
    let {data} = this.inferredState.gameTree.get(treePosition)

    return data.PL != null
      ? data.PL[0] === 'W'
        ? -1
        : 1
      : data.B != null || (data.HA != null && +data.HA[0] >= 1)
        ? -1
        : 1
  }

  setPlayer(treePosition, sign) {
    if (this.aiMatchController.isActive()) return this._notifyAiMatchLocked()
    let newTree = this.inferredState.gameTree.mutate((draft) => {
      let node = draft.get(treePosition)
      let intendedSign =
        node.data.B != null || (node.data.HA != null && +node.data.HA[0] >= 1)
          ? -1
          : +(node.data.W != null)

      if (intendedSign === sign || sign === 0) {
        draft.removeProperty(treePosition, 'PL')
      } else {
        draft.updateProperty(treePosition, 'PL', [sign > 0 ? 'B' : 'W'])
      }
    })

    this.setCurrentTreePosition(newTree, treePosition)
  }

  getComment(treePosition) {
    let {data} = this.inferredState.gameTree.get(treePosition)

    return {
      title: data.N != null ? data.N[0].trim() : null,
      comment: data.C != null ? data.C[0] : null,
      hotspot: data.HO != null,
      moveAnnotation:
        data.BM != null
          ? 'BM'
          : data.TE != null
            ? 'TE'
            : data.DO != null
              ? 'DO'
              : data.IT != null
                ? 'IT'
                : null,
      positionAnnotation:
        data.UC != null
          ? 'UC'
          : data.GW != null
            ? 'GW'
            : data.DM != null
              ? 'DM'
              : data.GB != null
                ? 'GB'
                : null,
    }
  }

  setComment(treePosition, data) {
    if (this.aiMatchController.isActive()) return this._notifyAiMatchLocked()
    let newTree = this.inferredState.gameTree.mutate((draft) => {
      for (let [key, prop] of [
        ['title', 'N'],
        ['comment', 'C'],
      ]) {
        if (key in data) {
          if (data[key] && data[key] !== '') {
            draft.updateProperty(treePosition, prop, [data[key]])
          } else {
            draft.removeProperty(treePosition, prop)
          }
        }
      }

      if ('hotspot' in data) {
        if (data.hotspot) {
          draft.updateProperty(treePosition, 'HO', ['1'])
        } else {
          draft.removeProperty(treePosition, 'HO')
        }
      }

      let clearProperties = (properties) =>
        properties.forEach((p) => draft.removeProperty(treePosition, p))

      if ('moveAnnotation' in data) {
        let moveProps = {BM: '1', DO: '', IT: '', TE: '1'}
        clearProperties(Object.keys(moveProps))

        if (data.moveAnnotation != null) {
          draft.updateProperty(treePosition, data.moveAnnotation, [
            moveProps[data.moveAnnotation],
          ])
        }
      }

      if ('positionAnnotation' in data) {
        let positionProps = {UC: '1', GW: '1', GB: '1', DM: '1'}
        clearProperties(Object.keys(positionProps))

        if (data.positionAnnotation != null) {
          draft.updateProperty(treePosition, data.positionAnnotation, [
            positionProps[data.positionAnnotation],
          ])
        }
      }
    })

    this.setCurrentTreePosition(newTree, treePosition)
  }

  toggleMoveAnnotation(treePosition, annotation) {
    // Move annotations (TE/IT/DO/BM) are mutually exclusive — setComment clears
    // the others when one is set — so toggling one that's already present just
    // clears it back to no annotation.
    let node = this.inferredState.gameTree.get(treePosition)
    this.setComment(treePosition, {
      moveAnnotation: node.data[annotation] != null ? null : annotation,
    })
  }

  copyVariation(treePosition) {
    let node = this.inferredState.gameTree.get(treePosition)
    let copy = {
      id: node.id,
      data: Object.assign({}, node.data),
      parentId: null,
      children: node.children,
    }

    let stripProperties = setting.get('edit.copy_variation_strip_props')

    for (let prop of stripProperties) {
      delete copy.data[prop]
    }

    this.copyVariationData = copy
  }

  cutVariation(treePosition) {
    this.copyVariation(treePosition)
    this.removeNode(treePosition, {suppressConfirmation: true})
  }

  pasteVariation(treePosition) {
    if (this.aiMatchController.isActive()) return this._notifyAiMatchLocked()
    if (this.copyVariationData == null) return

    this.closeDrawer()
    this.setMode('play')

    let newPosition
    let copied = this.copyVariationData
    let newTree = this.inferredState.gameTree.mutate((draft) => {
      let inner = (id, children) => {
        let childIds = []

        for (let child of children) {
          let childId = draft.appendNode(id, child.data)
          childIds.push(childId)

          inner(childId, child.children)
        }

        return childIds
      }

      newPosition = inner(treePosition, [copied])[0]
    })

    this.setCurrentTreePosition(newTree, newPosition)
  }

  flattenVariation(treePosition) {
    if (this.aiMatchController.isActive()) return this._notifyAiMatchLocked()
    this.closeDrawer()
    this.setMode('play')

    let {gameTrees} = this.state
    let {gameTree: tree} = this.inferredState
    let gameIndex = gameTrees.findIndex((t) => t.root.id === tree.root.id)
    if (gameIndex < 0) return

    let board = gametree.getBoard(tree, treePosition)
    let playerSign = this.getPlayer(treePosition)
    let inherit = setting.get('edit.flatten_inherit_root_props')

    let newTree = tree.mutate((draft) => {
      draft.makeRoot(treePosition)

      for (let prop of ['AB', 'AW', 'AE', 'B', 'W']) {
        draft.removeProperty(treePosition, prop)
      }

      for (let prop of inherit) {
        draft.updateProperty(treePosition, prop, tree.root.data[prop])
      }

      for (let x = 0; x < board.width; x++) {
        for (let y = 0; y < board.height; y++) {
          let sign = board.get([x, y])
          if (sign == 0) continue

          draft.addToProperty(
            treePosition,
            sign > 0 ? 'AB' : 'AW',
            sgf.stringifyVertex([x, y]),
          )
        }
      }
    })

    this.setState({
      gameTrees: gameTrees.map((t, i) => (i === gameIndex ? newTree : t)),
    })
    this.setCurrentTreePosition(newTree, newTree.root.id)
    this.setPlayer(treePosition, playerSign)
  }

  makeMainVariation(treePosition) {
    if (this.aiMatchController.isActive()) return this._notifyAiMatchLocked()
    this.closeDrawer()
    this.setMode('play')

    let {gameCurrents, gameTrees} = this.state
    let {gameTree: tree} = this.inferredState
    let gameIndex = gameTrees.findIndex((t) => t.root.id === tree.root.id)
    if (gameIndex < 0) return

    let newTree = tree.mutate((draft) => {
      let id = treePosition

      while (id != null) {
        draft.shiftNode(id, 'main')
        id = draft.get(id).parentId
      }
    })

    gameCurrents[gameIndex] = {}
    this.setState({gameCurrents})
    this.setCurrentTreePosition(newTree, treePosition)
  }

  shiftVariation(treePosition, step) {
    if (this.aiMatchController.isActive()) return this._notifyAiMatchLocked()
    this.closeDrawer()
    this.setMode('play')

    let shiftNode = null
    let {gameTree: tree} = this.inferredState

    for (let node of tree.listNodesVertically(treePosition, -1, {})) {
      let parent = tree.get(node.parentId)

      if (parent.children.length >= 2) {
        shiftNode = node
        break
      }
    }

    if (shiftNode == null) return

    let newTree = tree.mutate((draft) => {
      draft.shiftNode(shiftNode.id, step >= 0 ? 'right' : 'left')
    })

    this.setCurrentTreePosition(newTree, treePosition)
  }

  async removeNode(treePosition, {suppressConfirmation = false} = {}) {
    if (this.aiMatchController.isActive()) return this._notifyAiMatchLocked()
    let t = i18n.context('sabaki.node')
    let {gameTree: tree} = this.inferredState
    let node = tree.get(treePosition)
    let noParent = node.parentId == null

    if (
      suppressConfirmation !== true &&
      setting.get('edit.show_removenode_warning')
    ) {
      let answer = await dialog.showMessageBox(
        t('Do you really want to remove this node?'),
        'warning',
        [t('Remove Node'), t('Cancel')],
        1,
      )
      if (answer === 1) return
    }

    this.closeDrawer()
    this.setMode('play')

    // Remove node

    let newTree = tree.mutate((draft) => {
      if (!noParent) {
        draft.removeNode(treePosition)
      } else {
        for (let child of node.children) {
          draft.removeNode(child.id)
        }

        for (let prop of ['AB', 'AW', 'AE', 'B', 'W']) {
          draft.removeProperty(node.id, prop)
        }
      }
    })

    this.setState(({gameCurrents, gameIndex}) => {
      if (!noParent) {
        if (gameCurrents[gameIndex][node.parentId] === node.id) {
          delete gameCurrents[gameIndex][node.parentId]
        }
      } else {
        delete gameCurrents[gameIndex][node.id]
      }

      return {gameCurrents}
    })

    this.setCurrentTreePosition(newTree, noParent ? node.id : node.parentId)
  }

  async removeOtherVariations(
    treePosition,
    {suppressConfirmation = false} = {},
  ) {
    if (this.aiMatchController.isActive()) return this._notifyAiMatchLocked()
    let t = i18n.context('sabaki.node')

    if (
      suppressConfirmation !== true &&
      setting.get('edit.show_removeothervariations_warning')
    ) {
      let answer = await dialog.showMessageBox(
        t('Do you really want to remove all other variations?'),
        'warning',
        [t('Remove Variations'), t('Cancel')],
        1,
      )
      if (answer === 1) return
    }

    this.closeDrawer()
    this.setMode('play')

    let {gameCurrents, gameTrees} = this.state
    let {gameTree: tree} = this.inferredState
    let gameIndex = gameTrees.findIndex((t) => t.root.id === tree.root.id)
    if (gameIndex < 0) return

    let newTree = tree.mutate((draft) => {
      // Remove all subsequent variations

      for (let node of tree.listNodesVertically(
        treePosition,
        1,
        gameCurrents[gameIndex],
      )) {
        if (node.children.length <= 1) continue

        let next = tree.navigate(node.id, 1, gameCurrents[gameIndex])

        for (let child of node.children) {
          if (child.id === next.id) continue
          draft.removeNode(child.id)
        }
      }

      // Remove all precedent variations

      let prevId = treePosition

      for (let node of tree.listNodesVertically(treePosition, -1, {})) {
        if (node.id !== prevId && node.children.length > 1) {
          gameCurrents[gameIndex][node.id] = prevId

          for (let child of node.children) {
            if (child.id === prevId) continue
            draft.removeNode(child.id)
          }
        }

        prevId = node.id
      }
    })

    this.setState({gameCurrents})
    this.setCurrentTreePosition(newTree, treePosition)
  }

  // Menus

  openNodeMenu(treePosition, {x, y} = {}) {
    helper.popupMenu(this.getNodeMenuTemplate(treePosition), x, y)
  }

  getNodeMenuTemplate(treePosition) {
    let commentMenu = this.getCommentMenuTemplate(treePosition)

    let t = i18n.context('menu.edit')
    return [
      {
        label: t('&Copy Variation'),
        click: () => this.copyVariation(treePosition),
      },
      {
        label: t('Cu&t Variation'),
        click: () => this.cutVariation(treePosition),
      },
      {
        label: t('&Paste Variation'),
        click: () => this.pasteVariation(treePosition),
      },
      {type: 'separator'},
      {
        label: t('Make Main &Variation'),
        click: () => this.makeMainVariation(treePosition),
      },
      {
        label: t('Shift &Left'),
        click: () => this.shiftVariation(treePosition, -1),
      },
      {
        label: t('Shift Ri&ght'),
        click: () => this.shiftVariation(treePosition, 1),
      },
      {type: 'separator'},
      {
        label: t('&Flatten'),
        click: () => this.flattenVariation(treePosition),
      },
      {
        label: t('&Remove Node'),
        click: () => this.removeNode(treePosition),
      },
      {
        label: t('Remove &Other Variations'),
        click: () => this.removeOtherVariations(treePosition),
      },
      {type: 'separator'},
      {
        label: t('&Annotate'),
        submenu: [
          {
            label: t('Add/&View Comment'),
            click: () => this.openCommentEditor(treePosition),
          },
          {type: 'separator'},
          ...commentMenu,
        ],
      },
    ]
  }

  openCommentMenu(treePosition, {x, y} = {}) {
    let template = this.getCommentMenuTemplate(treePosition)

    helper.popupMenu(template, x, y)
  }

  getCommentMenuTemplate(treePosition) {
    let t = i18n.context('menu.comment')
    let node = this.inferredState.gameTree.get(treePosition)

    let template = [
      {
        label: t('&Clear Annotations'),
        click: () => {
          this.setComment(treePosition, {
            positionAnnotation: null,
            moveAnnotation: null,
          })
        },
      },
      {type: 'separator'},
      {
        label: t('Good for &Black'),
        type: 'checkbox',
        data: {positionAnnotation: 'GB'},
      },
      {
        label: t('&Unclear Position'),
        type: 'checkbox',
        data: {positionAnnotation: 'UC'},
      },
      {
        label: t('&Even Position'),
        type: 'checkbox',
        data: {positionAnnotation: 'DM'},
      },
      {
        label: t('Good for &White'),
        type: 'checkbox',
        data: {positionAnnotation: 'GW'},
      },
    ]

    if (node.data.B != null || node.data.W != null) {
      template.push(
        {type: 'separator'},
        {
          label: t('&Good Move'),
          type: 'checkbox',
          data: {moveAnnotation: 'TE'},
        },
        {
          label: t('&Interesting Move'),
          type: 'checkbox',
          data: {moveAnnotation: 'IT'},
        },
        {
          label: t('&Doubtful Move'),
          type: 'checkbox',
          data: {moveAnnotation: 'DO'},
        },
        {
          label: t('B&ad Move'),
          type: 'checkbox',
          data: {moveAnnotation: 'BM'},
        },
      )
    }

    template.push(
      {type: 'separator'},
      {
        label: t('&Hotspot'),
        type: 'checkbox',
        data: {hotspot: true},
      },
    )

    for (let item of template) {
      if (!('data' in item)) continue

      let [key] = Object.keys(item.data)
      let prop = key === 'hotspot' ? 'HO' : item.data[key]

      item.checked = node.data[prop] != null
      if (item.checked) item.data[key] = null

      item.click = () => this.setComment(treePosition, item.data)
    }

    return template
  }

  openVariationMenu(
    sign,
    moves,
    {x, y, appendSibling = false, startNodeProperties = {}} = {},
  ) {
    let t = i18n.context('menu.variation')
    let {treePosition} = this.state
    let tree = this.inferredState.gameTree

    helper.popupMenu(
      [
        {
          label: t('&Add Variation'),
          click: async () => {
            let isRootNode = tree.get(treePosition).parentId == null

            if (appendSibling && isRootNode) {
              await dialog.showMessageBox(
                t('The root node cannot have sibling nodes.'),
                'warning',
              )
              return
            }

            let [color, opponent] = sign > 0 ? ['B', 'W'] : ['W', 'B']

            let newTree = tree.mutate((draft) => {
              let parentId = !appendSibling
                ? treePosition
                : tree.get(treePosition).parentId
              let variationData = moves.map((vertex, i) =>
                Object.assign(
                  {
                    [i % 2 === 0 ? color : opponent]: [
                      sgf.stringifyVertex(vertex),
                    ],
                  },
                  i === 0 ? startNodeProperties : {},
                ),
              )

              for (let data of variationData) {
                parentId = draft.appendNode(parentId, data)
              }
            })

            this.setCurrentTreePosition(newTree, treePosition)
          },
        },
      ],
      x,
      y,
    )
  }

  openEnginesMenu({x, y} = {}) {
    let t = i18n.context('menu.engines')
    let engines = setting.get('engines.list')

    helper.popupMenu(
      [
        ...engines.map((engine) => ({
          label: engine.name || t('(Unnamed Engine)'),
          click: () => {
            this.attachEngines([engine])
          },
        })),
        engines.length > 0 && {type: 'separator'},
        {
          label: t('Manage &Engines…'),
          click: () => {
            this.setState({preferencesTab: 'engines'})
            this.openDrawer('preferences')
          },
        },
      ].filter((x) => !!x),
      x,
      y,
    )
  }

  openEngineActionMenu(syncerId, {x, y} = {}) {
    let t = i18n.context('menu.engineAction')
    let syncer = this.state.attachedEngineSyncers.find(
      (syncer) => syncer.id === syncerId,
    )
    if (syncer == null) return

    helper.popupMenu(
      [
        {
          label: syncer.suspended ? t('&Start') : t('&Stop'),
          click: () => {
            if (syncer.suspended) syncer.start()
            else syncer.stop()
          },
        },
        {
          label: t('&Detach'),
          click: () => {
            this.detachEngines([syncerId])
          },
        },
        {type: 'separator'},
        {
          label: t('S&ynchronize'),
          click: () => {
            this.syncEngine(syncerId, this.state.treePosition)
          },
        },
        {
          label: t('&Generate Move'),
          enabled:
            !this.state.engineGameOngoing ||
            (this.state.blackEngineSyncerId !== syncerId &&
              this.state.whiteEngineSyncerId !== syncerId),
          click: async () => {
            this.generateMove(syncerId, this.state.treePosition)
          },
        },
        {type: 'separator'},
        {
          label: t('Set as &Analyzer'),
          type: 'checkbox',
          checked: this.state.analyzingEngineSyncerId === syncerId,
          click: () => {
            if (this.state.analyzingEngineSyncerId === syncerId) {
              this.stopAnalysis()
            } else {
              this.startAnalysis(syncerId)
            }
          },
        },
        {
          label: t('Set as &Black Player'),
          type: 'checkbox',
          checked: this.state.blackEngineSyncerId === syncerId,
          click: () => {
            this.setState((state) => ({
              blackEngineSyncerId:
                state.blackEngineSyncerId === syncerId ? null : syncerId,
            }))
          },
        },
        {
          label: t('Set as &White Player'),
          type: 'checkbox',
          checked: this.state.whiteEngineSyncerId === syncerId,
          click: () => {
            this.setState((state) => ({
              whiteEngineSyncerId:
                state.whiteEngineSyncerId === syncerId ? null : syncerId,
            }))
          },
        },
        {type: 'separator'},
        {
          label: t('&Go to Engine'),
          click: () => {
            if (syncer.treePosition != null) {
              this.setCurrentTreePosition(
                this.state.gameTrees[this.state.gameIndex],
                syncer.treePosition,
              )
            }
          },
        },
      ],
      x,
      y,
    )
  }
}

export default new Sabaki()
