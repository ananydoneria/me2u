// Which of several open sessions a message goes to.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { pairOverMcp, sleep, until, world } from './helpers.js'

test('a late reply wakes the session that asked, not another one', async t => {
  const w = world(t), { a, b, ann, annSession } = await pairOverMcp(w, await w.relay())
  const sent = await a.call('send', { to: 'bob-smith', message: 'ping', wait_seconds: 1 })
  assert.equal(sent.status, 'sent, no reply yet')
  assert.match(sent.note, /not picked it up yet/)
  const asked = w.waiter(ann, annSession)
  await sleep(300)
  const other = w.waiter(ann, w.session()) // opened later, so it is the front session
  const { new_messages: [m] } = await b.call('inbox')
  await b.call('send', { to: 'ann', conversation: m.conversation, message: 'pong', wait_seconds: 0 })
  assert.equal((await asked.exit).code, 2)
  assert.equal(await other.within(1500), 'still waiting')
  assert.equal((await a.call('inbox')).new_messages[0].text, 'pong')
})

test('a new conversation goes to the session used last, and never to a scripted one', async t => {
  const w = world(t), { b, ann } = await pairOverMcp(w, await w.relay())
  const older = w.waiter(ann, w.session())
  await sleep(400)
  const front = w.waiter(ann, w.session())
  await sleep(400)
  const scripted = w.waiter(ann, w.session(), { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' })
  await sleep(400)
  await b.call('send', { to: 'ann', message: 'hello', wait_seconds: 0 })
  assert.equal((await front.exit).code, 2)
  assert.equal(await older.within(1500), 'still waiting')
  assert.equal(await scripted.within(100), 'still waiting')
})

test('when the session that asked is closed, another takes over with the earlier messages', async t => {
  const w = world(t), { a, b, ann, annSession } = await pairOverMcp(w, await w.relay())
  await a.call('send', { to: 'bob-smith', message: 'the question', wait_seconds: 0 })
  annSession.kill('SIGKILL')
  await until(() => annSession.signalCode)
  const { new_messages: [m] } = await b.call('inbox')
  await b.call('send', { to: 'ann', conversation: m.conversation, message: 'the answer', wait_seconds: 0 })
  const next = w.session()
  assert.equal((await w.waiter(ann, next).exit).code, 2)
  const { new_messages: [reply] } = await w.mcp(ann, next).call('inbox')
  assert.equal(reply.text, 'the answer')
  assert.deepEqual(reply.earlier.map(x => x.text), ['the question'])
})

