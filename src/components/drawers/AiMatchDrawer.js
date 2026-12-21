import {h, Component} from 'preact'
import classNames from 'classnames'

import sabaki from '../../modules/sabaki.js'
import i18n from '../../i18n.js'
import Drawer from './Drawer.js'

const t = i18n.context('AiMatchDrawer')

const RULES = ['Chinese', 'Japanese', 'AGA', 'New Zealand']
const BOARD_SIZES = [9, 13, 19]

function toOptionalNumber(value) {
  if (value == null) return null
  let text = String(value).trim()
  if (text === '') return null
  let number = Number(text)
  return Number.isFinite(number) ? number : NaN
}

function engineIndexFor(engines, path, name, fallback) {
  if (engines.length === 0) return -1 // null; "no engine" set by caller
  if (path != null) {
    let index = engines.findIndex(
      (engine) => engine.path === path && (name == null || engine.name === name),
    )
    if (index < 0)
      index = engines.findIndex((engine) => engine.path === path)
    if (index >= 0) return index
  }
  return Math.min(fallback, engines.length - 1)
}

function initialForm(props) {
  let engines = props.engines || []
  let setup = props.aiMatchSetup || {}

  return {
    boardSize: BOARD_SIZES.includes(+setup.boardSize) ? +setup.boardSize : 9,
    komi: setup.komi == null ? '6.5' : String(setup.komi),
    rules: RULES.includes(setup.rules) ? setup.rules : 'Chinese',
    blackEngineIndex: engineIndexFor(
      engines,
      setup.blackEnginePath,
      setup.blackEngineName,
      0,
    ),
    whiteEngineIndex: engineIndexFor(
      engines,
      setup.whiteEnginePath,
      setup.whiteEngineName,
      engines.length > 1 ? 1 : 0,
    ),
    blackTimeSec: setup.blackTimeSec == null ? '' : String(setup.blackTimeSec),
    whiteTimeSec: setup.whiteTimeSec == null ? '' : String(setup.whiteTimeSec),
    blackMaxVisits:
      setup.blackMaxVisits == null ? '' : String(setup.blackMaxVisits),
    whiteMaxVisits:
      setup.whiteMaxVisits == null ? '' : String(setup.whiteMaxVisits),
    moveTimeoutSec:
      setup.moveTimeoutSec == null ? '60' : String(setup.moveTimeoutSec),
    error: null,
  }
}

function statusHeadline(match) {
  let {status, turn, sideToMove, options, result, endReason} = match

  if (status === 'running') {
    if (turn != null)
      return t((p) => `${p.side} to play — ${p.engine} is thinking${p.retry}…`, {
        side: turn.color === 'B' ? t('Black') : t('White'),
        engine: turn.engineName,
        retry: turn.attempt > 1 ? ` (${t('retry')} ${turn.attempt - 1})` : '',
      })
    return t('Starting engines…')
  }

  if (status === 'paused') {
    let side = sideToMove === 'W' ? 'white' : 'black'
    let engine =
      options != null && options[side] != null ? options[side].engineName : ''
    return t((p) => `Paused — ${p.side} to play (${p.engine})`, {
      side: sideToMove === 'W' ? t('White') : t('Black'),
      engine,
    })
  }

  if (status === 'stopping') return t('Stopping…')

  if (status === 'ended') {
    let reasons = {
      passes: t('two passes'),
      resign: t('resignation'),
      stopped: t('stopped by you'),
      timeout: t('timeout'),
      crash: t('engine crash'),
      'engine-error': t('engine error'),
      illegal: t('illegal move'),
      error: t('error'),
    }
    let reason = reasons[endReason] || endReason
    return result != null
      ? t((p) => `Finished — ${p.result} (${p.reason})`, {result, reason})
      : t((p) => `Finished — ${p.reason}`, {reason})
  }

  return ''
}

export default class AiMatchDrawer extends Component {
  constructor(props) {
    super(props)

    this.state = initialForm(props)

    this.handleInput = [
      'komi',
      'rules',
      'blackTimeSec',
      'whiteTimeSec',
      'blackMaxVisits',
      'whiteMaxVisits',
      'moveTimeoutSec',
    ].reduce((acc, key) => {
      acc[key] = (evt) => {
        this.setState({[key]: evt.currentTarget.value, error: null})
      }
      return acc
    }, {})

    this.handleEngineChange = ['blackEngineIndex', 'whiteEngineIndex'].reduce(
      (acc, key) => {
        acc[key] = (evt) => {
          this.setState({[key]: Number(evt.currentTarget.value), error: null})
        }
        return acc
      },
      {},
    )

    this.handleBoardSizeClick = (size) => () => {
      this.setState({boardSize: size, error: null})
    }

    this.handleStart = (evt) => {
      evt.preventDefault()

      let engines = this.props.engines || []
      let black = engines[this.state.blackEngineIndex]
      let white = engines[this.state.whiteEngineIndex]
      let errors = []

      if (black == null || white == null)
        errors.push(
          t(
            'Choose an engine for Black and for White. If the list is empty, add engines under Preferences → Engines.',
          ),
        )

      let komi = Number(this.state.komi)
      if (!Number.isFinite(komi))
        errors.push(t('Komi must be a number (for example 6.5).'))

      let timeout = Number(this.state.moveTimeoutSec)
      if (!Number.isFinite(timeout) || timeout <= 0)
        errors.push(t('Move timeout must be a positive number of seconds.'))

      for (let side of ['black', 'white']) {
        let time = toOptionalNumber(this.state[`${side}TimeSec`])
        if (time != null && (!Number.isFinite(time) || time <= 0))
          errors.push(
            t((p) => `${p.side} time per move must be a positive number (or empty for the engine default).`, {
              side: side === 'black' ? t('Black') : t('White'),
            }),
          )

        let visits = toOptionalNumber(this.state[`${side}MaxVisits`])
        if (
          visits != null &&
          (!Number.isInteger(visits) || visits < 1)
        )
          errors.push(
            t((p) => `${p.side} visit limit must be a whole number of at least 1 (or empty for the engine default).`, {
              side: side === 'black' ? t('Black') : t('White'),
            }),
          )
      }

      if (errors.length > 0) {
        this.setState({error: errors.join(' ')})
        return
      }

      this.setState({error: null})

      let setup = {
        boardSize: this.state.boardSize,
        komi,
        rules: this.state.rules,
        blackEnginePath: black.path,
        blackEngineName: black.name,
        whiteEnginePath: white.path,
        whiteEngineName: white.name,
        blackTimeSec: toOptionalNumber(this.state.blackTimeSec),
        whiteTimeSec: toOptionalNumber(this.state.whiteTimeSec),
        blackMaxVisits: toOptionalNumber(this.state.blackMaxVisits),
        whiteMaxVisits: toOptionalNumber(this.state.whiteMaxVisits),
        moveTimeoutSec: timeout,
      }

      sabaki.startAiMatchFromSetup(setup)
    }

    this.handlePause = () => sabaki.pauseAiMatch()
    this.handleResume = () => sabaki.resumeAiMatch()
    this.handleStop = () => {
      sabaki.stopAiMatch()
    }
    this.handleReset = () => {
      sabaki.resetAiMatch()
    }
    this.handleSave = () => {
      sabaki.saveFile(sabaki.state.representedFilename)
    }
    this.handleClose = () => sabaki.closeDrawer()
    this.handleManageEngines = () => {
      sabaki.setState({preferencesTab: 'engines'})
      sabaki.openDrawer('preferences')
    }
  }

  componentWillReceiveProps(nextProps) {
    if (!this.props.show && nextProps.show) {
      this.setState(initialForm(nextProps))
      return
    }

    if (
      this.props.aiMatch != null &&
      nextProps.aiMatch != null &&
      this.props.aiMatch.status !== 'idle' &&
      nextProps.aiMatch.status === 'idle'
    ) {
      // The user pressed "New match": return to the setup form.
      this.setState(initialForm(nextProps))
    }
  }

  shouldComponentUpdate(nextProps) {
    return nextProps.show || nextProps.show !== this.props.show
  }

  renderSetup({engines}, state) {
    return h(
      'form',
      {
        class: 'ai-match-form',
        onSubmit: this.handleStart,
        // Our own validation below gives friendlier messages and accepts
        // arbitrary decimals (e.g. 0.3 s/move); native HTML step validation
        // would otherwise block the submit with a browser bubble.
        noValidate: true,
      },

      engines.length === 0 &&
        h(
          'p',
          {class: 'ai-match-warning'},
          t(
            'No engines are configured yet. Add a GTP engine under Preferences → Engines (for example GNU Go, Fuego, Pachi or KataGo).',
          ),
          ' ',
          h(
            'button',
            {type: 'button', onClick: this.handleManageEngines},
            t('Manage engines…'),
          ),
        ),

      h(
        'div',
        {class: 'ai-match-grid'},

        h(
          'div',
          {class: 'ai-match-row ai-match-head'},
          h('span', {}, ''),
          h('span', {}, t('Engine')),
          h('span', {}, t('Time per move (s)')),
          h('span', {}, t('Max visits (KataGo only)')),
        ),

        ['black', 'white'].map((side) =>
          h(
            'div',
            {class: 'ai-match-row'},
            h(
              'span',
              {class: 'ai-match-side-label'},
              h('img', {
                src: `./img/ui/${side}.svg`,
                height: 14,
                alt: side === 'black' ? t('Black') : t('White'),
              }),
              ' ',
              side === 'black' ? t('Black') : t('White'),
            ),
            h(
              'select',
              {
                value: state[`${side}EngineIndex`],
                onChange: this.handleEngineChange[`${side}EngineIndex`],
                'aria-label':
                  side === 'black' ? t('Black engine') : t('White engine'),
              },
              engines.map((engine, index) =>
                h(
                  'option',
                  {value: index},
                  engine.name || t('(Unnamed engine)'),
                ),
              ),
            ),
            h('input', {
              type: 'number',
              min: '0',
              step: 'any',
              placeholder: t('default'),
              'aria-label':
                side === 'black' ? t('Black time per move') : t('White time per move'),
              value: state[`${side}TimeSec`],
              onInput: this.handleInput[`${side}TimeSec`],
              title: t(
                'Suggested time per move in seconds (time_settings 0 N 1). Leave empty to use the engine default.',
              ),
            }),
            h('input', {
              type: 'number',
              min: '1',
              step: '1',
              placeholder: t('default'),
              'aria-label':
                side === 'black' ? t('Black max visits') : t('White max visits'),
              value: state[`${side}MaxVisits`],
              onInput: this.handleInput[`${side}MaxVisits`],
              title: t(
                'KataGo maxVisits (kata-set-param maxVisits N). Ignored by engines without that command.',
              ),
            }),
          ),
        ),

        h(
          'div',
          {class: 'ai-match-row ai-match-options'},
          h('span', {class: 'ai-match-side-label'}, t('Board')),
          h(
            'div',
            {class: 'ai-match-segmented'},
            BOARD_SIZES.map((size) =>
              h(
                'button',
                {
                  type: 'button',
                  class: classNames({active: state.boardSize === size}),
                  onClick: this.handleBoardSizeClick(size),
                },
                `${size}×${size}`,
              ),
            ),
          ),
          h(
            'label',
            {},
            t('Komi'),
            ' ',
            h('input', {
              type: 'number',
              step: '0.5',
              value: state.komi,
              onInput: this.handleInput.komi,
              class: 'ai-match-komi',
            }),
          ),
          h(
            'label',
            {},
            t('Rules'),
            ' ',
            h(
              'select',
              {value: state.rules, onChange: this.handleInput.rules},
              RULES.map((rule) => h('option', {value: rule}, rule)),
            ),
          ),
          h(
            'label',
            {
              title: t(
                'A move (including engine sync) that takes longer than this triggers a timeout. The match retries once and then forfeits.',
              ),
            },
            t('Move timeout (s)'),
            ' ',
            h('input', {
              type: 'number',
              min: '1',
              step: 'any',
              value: state.moveTimeoutSec,
              onInput: this.handleInput.moveTimeoutSec,
              class: 'ai-match-timeout',
            }),
          ),
        ),
      ),

      state.error != null &&
        h('p', {class: 'ai-match-error'}, state.error),

      h(
        'div',
        {class: 'ai-match-actions'},
        h(
          'button',
          {
            type: 'submit',
            class: 'primary',
            disabled: engines.length === 0,
          },
          t('Start match'),
        ),
        h(
          'button',
          {type: 'button', onClick: this.handleManageEngines},
          t('Manage engines…'),
        ),
        h(
          'span',
          {class: 'ai-match-hint'},
          t(
            'Starting a match replaces the current game. You will be asked to save unsaved changes first. During the match the board is locked; Pause, Resume and Stop are always available.',
          ),
        ),
      ),
    )
  }

  renderLive(aiMatch, state) {
    let status = aiMatch.status
    let options = aiMatch.options || {}
    let moves = aiMatch.moves.slice(-10)
    let note =
      aiMatch.error != null
        ? aiMatch.error
        : aiMatch.warnings.length > 0
          ? aiMatch.warnings[aiMatch.warnings.length - 1].message
          : null
    let showDetail =
      aiMatch.detail != null &&
      aiMatch.detail !== '' &&
      aiMatch.detail !== note

    return h(
      'div',
      {class: 'ai-match-live'},

      h(
        'div',
        {class: 'ai-match-status'},
        h('span', {
          class: classNames('ai-match-dot', status),
        }),
        h('strong', {}, statusHeadline(aiMatch)),
        options.boardSize != null &&
          h(
            'span',
            {class: 'ai-match-meta'},
            `${options.boardSize}×${options.boardSize} · ${options.rules} · ${t('komi')} ${options.komi} · ${aiMatch.moveNumber} ${t('moves')}`,
          ),
      ),

      h(
        'div',
        {class: 'ai-match-players'},
        ['black', 'white'].map((key) => {
          let sideOptions = options[key] || {}
          let isTurn =
            (status === 'running' &&
              aiMatch.turn != null &&
              aiMatch.turn.engineKey === key) ||
            (status === 'paused' &&
              aiMatch.sideToMove === (key === 'black' ? 'B' : 'W'))

          return h(
            'div',
            {
              class: classNames('ai-match-player', key, {active: isTurn}),
            },
            h('img', {
              src: `./img/ui/${key}.svg`,
              height: 16,
              alt: key === 'black' ? t('Black') : t('White'),
            }),
            h('span', {class: 'role'}, key === 'black' ? t('Black') : t('White')),
            h('strong', {}, sideOptions.engineName || '—'),
            h(
              'small',
              {},
              [
                sideOptions.timeSec != null ? `${sideOptions.timeSec}s` : null,
                sideOptions.maxVisits != null
                  ? `${sideOptions.maxVisits} ${t('visits')}`
                  : null,
              ]
                .filter((x) => x != null)
                .join(' · '),
            ),
          )
        }),
      ),

      h(
        'div',
        {class: 'ai-match-movebox'},
        h('span', {class: 'label'}, t('Moves')),
        moves.length === 0
          ? h('span', {class: 'empty'}, t('No moves yet.'))
          : h(
              'ol',
              {class: 'ai-match-moves', start: moves[0].number},
              moves.map((move) =>
                h(
                  'li',
                  {
                    key: move.number,
                    class: move.color === 'B' ? 'black' : 'white',
                  },
                  `${move.number}. ${move.coord}`,
                ),
              ),
            ),
      ),

      note != null &&
        h(
          'div',
          {class: classNames('ai-match-note', {error: aiMatch.error != null})},
          note,
        ),

      showDetail &&
        h('div', {class: 'ai-match-detail'}, aiMatch.detail),

      h(
        'div',
        {class: 'ai-match-actions'},
        status === 'running' &&
          h('button', {type: 'button', onClick: this.handlePause}, t('Pause')),
        status === 'paused' &&
          h(
            'button',
            {type: 'button', class: 'primary', onClick: this.handleResume},
            t('Resume'),
          ),
        (status === 'running' || status === 'paused') &&
          h(
            'button',
            {type: 'button', class: 'danger', onClick: this.handleStop},
            t('Stop'),
          ),
        status === 'stopping' &&
          h('span', {class: 'ai-match-hint'}, t('Stopping the engines…')),
        status === 'ended' &&
          h(
            'button',
            {type: 'button', class: 'primary', onClick: this.handleReset},
            t('New match'),
          ),
        status === 'ended' &&
          h(
            'button',
            {type: 'button', onClick: this.handleSave},
            t('Save SGF…'),
          ),
        h(
          'button',
          {type: 'button', onClick: this.handleClose},
          t('Close'),
        ),
      ),
    )
  }

  render(props, state) {
    let {show, aiMatch} = props
    let isIdle = aiMatch == null || aiMatch.status === 'idle'

    return h(
      Drawer,
      {
        type: 'aimatch-drawer',
        show,
      },

      h(
        'div',
        {class: 'ai-match-drawer'},
        h(
          'h2',
          {},
          t('AI vs. AI Match'),
          h(
            'span',
            {class: 'ai-match-subtitle'},
            t('Two GTP engines play each other on this board'),
          ),
        ),
        isIdle ? this.renderSetup(props, state) : this.renderLive(aiMatch, state),
      ),
    )
  }
}
