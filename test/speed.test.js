// What makes messages fast: nobody waits for a clock, and nobody waits for the server when what they need is here already.
import assert from 'node:assert/strict'
import http from 'node:http'
import { test } from 'node:test'
import { connect, sleep, world } from './helpers.js'

/**
 * Four tries, spread over the second (or less) that a clock would take, so that at most one of them can hit it at the right
 * moment. The second fastest counts, because a busy computer can hold up any single one.
 */
async function secondBest(period, once) {
  const times = []
  for (let i = 0; i < 4; i++) times.push(await once(600 + i * period / 4, i))
  return times.sort((a, b) => a - b)[1]
}

test('a message wakes a waiting chat at once, and an answer ends the waiting at once', { timeout: 40_000 }, async t => {
  const w = world(t), { a, b, ann, annSession } = await connect(w)
  await a.call('listen', { on: true })
  const woken = await secondBest(1000, async (pause, i) => {
    const waiter = w.waiter(ann, annSession)
    await sleep(pause)
    const start = Date.now()
    await b.call('send', { to: 'ann', message: `wake up ${i}`, expects_reply: false })
    assert.equal((await waiter.exit).code, 2)
    const took = Date.now() - start
    await a.call('inbox')
    return took
  })
  assert.ok(woken < 200, `${woken} ms, although nothing had to be waited for`)

  const answered = await secondBest(300, async (pause, i) => {
    const asking = b.call('send', { to: 'ann', message: `question ${i}`, wait_seconds: 20 })
    await sleep(pause)
    const { new_messages: [{ conversation }] } = await a.call('inbox'), start = Date.now()
    await a.call('send', { to: 'bob', conversation, message: 'answer', expects_reply: false })
    assert.equal((await asking).status, 'replied')
    return Date.now() - start
  })
  assert.ok(answered < 60, `${answered} ms`)
})

test('a chat that was woken reads its message without waiting for the server', { timeout: 40_000 }, async t => {
  const w = world(t), { a, b, ann, annSession } = await connect(w)
  await a.call('listen', { on: true })
  const waiter = w.waiter(ann, annSession)
  await sleep(500)
  await b.call('send', { to: 'ann', message: 'are you there?', expects_reply: false })
  await waiter.exit
  const silent = http.createServer(() => {})
  await new Promise(r => silent.listen(0, '127.0.0.1', r))
  t.after(() => { silent.close(); silent.closeAllConnections() })
  ann.store.set('relay', `http://127.0.0.1:${silent.address().port}`)
  const start = Date.now()
  assert.deepEqual((await a.call('inbox')).new_messages.map(m => m.text), ['are you there?'])
  assert.ok(Date.now() - start < 1000, `took ${Date.now() - start} ms`)
})
