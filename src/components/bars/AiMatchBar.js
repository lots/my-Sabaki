import {h, Component} from 'preact'
import classNames from 'classnames'

import Bar from './Bar.js'
import i18n from '../../i18n.js'
import sabaki from '../../modules/sabaki.js'

const t = i18n.context('AiMatchBar')

export default class AiMatchBar extends Component {
  constructor() {
    super()

    this.handleTogglePause = () => {
      let match = this.props.aiMatch
      if (match == null) return
      if (match.status === 'paused') sabaki.resumeAiMatch()
      else if (match.status === 'running') sabaki.pauseAiMatch()
    }
    this.handleStop = () => {
      sabaki.stopAiMatch()
    }
    this.handleSetup = () => sabaki.openDrawer('aimatch')
  }

  shouldComponentUpdate(nextProps) {
    return (
      nextProps.mode !== this.props.mode ||
      nextProps.mode === 'aimatch' ||
      nextProps.aiMatch !== this.props.aiMatch
    )
  }

  render({mode, aiMatch}) {
    if (aiMatch == null) return null

    let {status, options, turn, sideToMove, result, moveNumber} = aiMatch
    let title

    if (status === 'running') {
      title =
        turn != null
          ? `${turn.color === 'B' ? t('Black') : t('White')} · ${turn.engineName}`
          : t('Starting…')
    } else if (status === 'paused') {
      title = `${t('Paused')} · ${sideToMove === 'W' ? t('White') : t('Black')} ${t('to play')}`
    } else if (status === 'stopping') {
      title = t('Stopping…')
    } else {
      title = result != null ? `${t('Finished')} · ${result}` : t('Finished')
    }

    return h(
      Bar,
      {type: 'aimatch', mode},

      h(
        'div',
        {class: 'ai-match-bar'},
        h('span', {class: classNames('ai-match-dot', status)}),
        h('strong', {}, title),
        options != null &&
          h(
            'span',
            {class: 'ai-match-bar-meta'},
            `${moveNumber} ${t('moves')} · ${options.boardSize}×${options.boardSize} · ${options.rules} · ${t('komi')} ${options.komi}`,
          ),
        (status === 'running' || status === 'paused') &&
          h(
            'button',
            {type: 'button', onClick: this.handleTogglePause},
            status === 'paused' ? t('Resume') : t('Pause'),
          ),
        (status === 'running' || status === 'paused') &&
          h(
            'button',
            {type: 'button', onClick: this.handleStop},
            t('Stop'),
          ),
        h(
          'button',
          {type: 'button', onClick: this.handleSetup},
          t('Setup…'),
        ),
      ),
    )
  }
}
