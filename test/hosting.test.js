// A relay on a small host: it sleeps, restarts, and sometimes loses an answer on the way back.
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { startRelay } from '../plugin/src/relay.js'
import { world } from './helpers.js'

const stop = server => new Promise(r => { server.close(r); server.closeAllConnections() })
const inbox = p => p.store.all(`SELECT text FROM messages WHERE direction = 'in' ORDER BY seq`).map(m => m.text)

test('contacts, open invites and waiting messages survive a restart', async t => {
  const w = world(t), dir = mkdtempSync(join(tmpdir(), 'me2u-relay-'))
  const db = join(dir, 'relay.db')
  let server = await startRelay({ port: 0, db })
  t.after(async () => { await stop(server); rmSync(dir, { recursive: true, force: true }) })
  const { port } = server.address(), relay = `http://127.0.0.1:${port}`
  const restart = async () => { await stop(server); server = await startRelay({ port, db }) }
  const [ann, bob, cat] = ['ann', 'bob', 'cat'].map(w.person)
  await w.pair(relay, ann, bob)
  const { code } = await ann.client.invite({ alias: 'cat' })
  await bob.client.send(bob.store.findContact('ann'), { text: 'while you were away', owner: 1 })
  await restart()
  await ann.client.pull()
  assert.deepEqual(inbox(ann), ['while you were away'])
  await cat.client.join({ code, name: 'Cat' })
  await restart()
  await ann.client.pull()
  assert.deepEqual(ann.store.contacts().map(c => c.alias), ['bob', 'cat'])
})

/** Sits in front of a relay like a host's gateway. `fault(req)` may return 'asleep' or 'lose the answer'. */
async function gateway(t, target, fault) {
  const server = http.createServer((req, res) => {
    const kind = fault(req)
    const fail = () => res.writeHead(502, { 'content-type': 'text/html' }).end('<h1>Application failed to respond</h1>')
    if (kind === 'asleep') return fail()
    const { host, port } = new URL(target)
    req.pipe(http.request({ host: host.split(':')[0], port, method: req.method, path: req.url, headers: req.headers }, up => {
      if (kind) { up.resume(); return fail() }
      res.writeHead(up.statusCode, up.headers); up.pipe(res)
    }))
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  t.after(() => stop(server))
  return `http://127.0.0.1:${server.address().port}`
}

test('waits for a sleeping relay to wake up', async t => {
  const w = world(t), ann = w.person('ann')
  let calls = 0
  const relay = await gateway(t, await w.relay(), () => ++calls <= 2 && 'asleep')
  assert.ok((await ann.client.invite({ name: 'Ann', relay })).code)
  assert.equal(calls, 3)
})

test('repeating a request whose answer was lost does nothing twice', async t => {
  const w = world(t), [ann, bob] = ['ann', 'bob'].map(w.person), lost = new Set()
  const relay = await gateway(t, await w.relay(), req => {
    const path = req.url.split('?')[0]
    return req.method === 'POST' && !lost.has(path) && lost.add(path) && 'lose the answer'
  })
  await w.pair(relay, ann, bob)
  assert.equal(ann.store.contacts().length, 1)
  await bob.client.send(bob.store.findContact('ann'), { text: 'once', owner: 1 })
  await ann.client.pull()
  await ann.client.pull()
  assert.deepEqual(inbox(ann), ['once'])
  assert.deepEqual([...lost].sort(), ['/v1/ack', '/v1/allow', '/v1/invite', '/v1/join', '/v1/send'])
})
