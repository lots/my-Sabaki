// Deterministic GTP engine used by the AI-vs-AI end-to-end tests.
//
// Usage (normally via Electron's process.execPath, like resignEngine.js):
//   scriptEngine.js --script "E5,G7,pass" [--delay-ms 50]
//                   [--score "B+2.5"] [--name "Script Black"]
//
// --script is a comma-separated list of genmove answers. The list is consumed
// in order and the last entry repeats forever. "hang" means the engine never
// answers that genmove (it stays busy, like a stuck search); "resign" is sent
// literally. Coordinates are board coordinates (use 9x9 points in the tests).
// --delay-ms makes genmove asynchronous, which is what pause/stop tests need.

const {Engine} = require('@sabaki/gtp')

let args = process.argv.slice(2)
let opt = (name, fallback) => {
  let index = args.indexOf(name)
  return index >= 0 && index + 1 < args.length ? args[index + 1] : fallback
}

let name = opt('--name', 'Script Engine')
let script = opt('--script', 'pass')
  .split(',')
  .map((x) => x.trim())
  .filter((x) => x !== '')
let delayMs = Number(opt('--delay-ms', '0')) || 0
let score = opt('--score', 'B+0.5')

if (script.length === 0) script = ['pass']

let engine = new Engine(name, '1.0')
let next = 0

for (let commandName of [
  'boardsize',
  'clear_board',
  'komi',
  'play',
  'undo',
  'time_settings',
  'time_per_move',
])
  engine.command(commandName, '')

engine.command('final_score', score)

engine.command('genmove', (_, out) => {
  let answer = script[Math.min(next, script.length - 1)]
  next += 1

  if (answer === 'hang') return // never calls out.send/end: the engine is stuck

  if (delayMs > 0) setTimeout(() => out.send(answer), delayMs)
  else out.send(answer)
})

engine.start()
