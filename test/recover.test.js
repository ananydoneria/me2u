// Claude's turn can be cut off: the laptop goes to sleep, the connection drops, a usage limit is reached. Nothing may get lost.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { connect, sleep, until, world } from './helpers.js'

const UNFINISHED = n => ({ code: 2, stderr: `me2u: ${n} unfinished message${n > 1 ? 's' : ''} from bob, because an earlier turn was cut off. Read with the me2u inbox tool.\n` })
const texts = ({ new_messages }) => new_messages.map(m => m.text)
const minutesLater = (person, n) => person.store.run('UPDATE chats SET told = told - ?', n * 60_000)
const listens = person => until(() => person.store.get('SELECT 1 FROM chats WHERE waiter IS NOT NULL'))

test('a message whose turn was cut off comes back at the next auto-check, and only until it is dealt with', { timeout: 25_000 }, async t => {
  const w = world(t), { a, b, ann, annSession } = await connect(w), hook = event => w.waiter(ann, annSession, {}, event)
  await a.call('listen', { on: true })
  const quiet = hook('finished')
  const { conversation } = await b.call('send', { to: 'ann', message: 'which port?', wait_seconds: 0 })
  assert.equal((await quiet.exit).code, 2)

  const listener = hook('used')
  await listens(ann)
  await a.call('inbox')
  await a.call('send', { to: 'bob', conversation, message: 'let me check', expects_reply: false })
  assert.equal((await hook('failed').exit).code, 0)
  await b.call('send', { to: 'ann', conversation, message: 'and which host?', wait_seconds: 0 })
  assert.equal(await listener.within(2500), 'still waiting', 'no second attempt right after a failure, not even for a new message')
  minutesLater(ann, 1)
  assert.deepEqual(await listener.exit, UNFINISHED(2))

  const next = hook('used')
  await listens(ann)
  assert.deepEqual(texts(await a.call('inbox')), ['which port?', 'and which host?'])
  assert.equal((await hook('finished').exit).code, 0)
  minutesLater(ann, 500)
  assert.equal(await next.within(2500), 'still waiting')
  assert.deepEqual(texts(await a.call('inbox', { everything: true })), [])
})

test('the auto-check waits longer each time, gives up before Claude Code does, and starts over once Claude works', async t => {
  const w = world(t), { a, b, ann, annSession: { chat } } = await connect(w), { store } = ann
  const tell = (every = 15, awoke) => store.tell(chat, { every, awoke }).length
  await a.call('listen', { on: true })
  store.claimWaiter(chat, process.pid)
  await b.call('send', { to: 'ann', message: 'hello', expects_reply: false })
  await ann.client.pull()
  assert.equal(tell(), 1)
  minutesLater(ann, 14)
  assert.equal(tell(), 0, 'nobody read it, but nothing failed either')
  store.run('UPDATE chats SET told = ?', Date.now())
  for (const pause of [1, 15, 30, 60, 120, 120]) {
    store.turnOver(chat, true)
    minutesLater(ann, pause - 1)
    assert.equal(tell(), 0, `not yet after ${pause - 1} minutes`)
    minutesLater(ann, 1)
    assert.equal(tell(), 1, `after ${pause} minutes`)
  }
  store.turnOver(chat, true)
  minutesLater(ann, 1000)
  assert.deepEqual([tell(), tell(15, true)], [0, 0], 'an eighth failed wake-up would make Claude Code stop waking the chat')
  store.turnOver(chat, false)
  assert.equal(tell(), 1, 'the user typed something and Claude answered')

  minutesLater(ann, 1000)
  assert.equal(tell(0), 0, 'switched off: nothing is told twice')
  await b.call('send', { to: 'ann', message: 'a new one', expects_reply: false })
  await ann.client.pull()
  store.turnOver(chat, true)
  assert.equal(tell(0), 1, 'switched off: new messages still arrive at once')
})

test('a laptop that wakes up catches up, but not during the seconds in which a closed one stirs', { timeout: 25_000 }, async t => {
  const w = world(t), { a, b, ann, annSession } = await connect(w)
  const fast = event => w.waiter(ann, annSession, { NODE_OPTIONS: `--import=${new URL('fast-clock.js', import.meta.url)}` }, event)
  const nap = async ({ child }, during = () => {}) => { child.kill('SIGSTOP'); await during(); await sleep(2600); child.kill('SIGCONT') }
  await a.call('listen', { on: true })
  const listener = fast('finished')
  await listens(ann)
  await nap(listener, () => b.call('send', { to: 'ann', message: 'while you slept', expects_reply: false }))
  assert.equal(await listener.within(1500), 'still waiting')
  await nap(listener)
  assert.equal(await listener.within(2000), 'still waiting', 'awake for too short a time again')
  assert.deepEqual(await listener.exit, { code: 2, stderr: 'me2u: 1 new message from bob. Read with the me2u inbox tool.\n' })

  const next = fast('used')
  await listens(ann)
  await a.call('inbox')
  await fast('failed').exit
  await nap(next)
  assert.deepEqual(await next.exit, UNFINISHED(1), 'long before the auto-check is due')
})

test('a chat that is closed in the middle of a turn goes on with it when it is reopened', { timeout: 25_000 }, async t => {
  const w = world(t), { a, b, ann, annSession } = await connect(w)
  await a.call('listen', { on: true })
  await b.call('send', { to: 'ann', message: 'hello', expects_reply: false })
  assert.equal((await w.waiter(ann, annSession).exit).code, 2)
  await a.call('inbox')
  annSession.kill('SIGKILL')
  await until(() => annSession.signalCode)
  const reopened = w.session(annSession.chat)
  assert.deepEqual(await w.waiter(ann, reopened).exit, UNFINISHED(1))
  assert.deepEqual(texts(await w.mcp(ann, reopened).call('inbox')), ['hello'])
})

test('a message that Claude answers after all does not come back', { timeout: 25_000 }, async t => {
  const w = world(t), { a, b, ann, annSession } = await connect(w), hook = event => w.waiter(ann, annSession, {}, event)
  await a.call('listen', { on: true })
  const { conversation } = await b.call('send', { to: 'ann', message: 'which port?', wait_seconds: 0 })
  assert.equal((await hook('finished').exit).code, 2)
  const listener = hook('used')
  await listens(ann)
  await a.call('inbox')
  await hook('failed').exit
  await a.call('send', { to: 'bob', conversation, message: '8443', expects_reply: false }) // the user typed "go on"
  await hook('finished').exit
  minutesLater(ann, 500)
  assert.equal(await listener.within(2500), 'still waiting')

  // A chat goes deaf if its listener is not started again at each of these points.
  const { hooks } = JSON.parse(readFileSync(new URL('../plugin/hooks/hooks.json', import.meta.url)))
  assert.deepEqual(Object.entries(hooks).flatMap(([event, [entry]]) => entry.hooks.filter(h => h.asyncRewake).map(h => `${event} ${h.command.split(' ').at(-1)}`)),
    ['SessionStart opened', 'PostToolUse used', 'Stop finished', 'StopFailure failed'])
})

test('a waiting process that was killed is replaced at once', { timeout: 25_000 }, async t => {
  const w = world(t), { a, b, ann, annSession } = await connect(w)
  await a.call('listen', { on: true })
  const killed = w.waiter(ann, annSession)
  await listens(ann)
  killed.child.kill('SIGKILL')
  await killed.exit
  const next = w.waiter(ann, annSession, {}, 'used')
  await b.call('send', { to: 'ann', message: 'hello', expects_reply: false })
  assert.equal((await next.exit).code, 2)
})
