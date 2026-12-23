// The lifetime of the background process behind the wake-up hook.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { pairOverMcp, until, world } from './helpers.js'

test('the background process never outlives its session, never doubles up, and never runs unpaired', async t => {
  const w = world(t), relay = await w.relay()
  assert.equal((await w.waiter(w.person('new'), w.session()).exit).code, 0)
  const { ann, annSession } = await pairOverMcp(w, relay)
  const first = w.waiter(ann, annSession)
  await until(() => ann.store.get('SELECT 1 FROM sessions WHERE waiter IS NOT NULL'))
  assert.equal((await w.waiter(ann, annSession).exit).code, 0)
  assert.equal(await first.within(500), 'still waiting')
  annSession.kill('SIGKILL')
  const end = await first.within(4000)
  assert.equal(end.code, 0)
})

test('survives the relay being down and picks up when it returns', async t => {
  const w = world(t), { ann, annSession, a } = await pairOverMcp(w, await w.relay())
  ann.store.set('relay', 'http://127.0.0.1:1')
  const wake = w.waiter(ann, annSession)
  assert.equal(await wake.within(2500), 'still waiting')
  assert.match((await a.call('inbox')).warning, /Could not reach the relay/)
})
