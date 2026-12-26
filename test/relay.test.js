// What the relay, and people who are not your contacts, cannot do; and what survives a small, unreliable host.
import assert from 'node:assert/strict'
import fs, { mkdtempSync, rmSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import * as crypto from '../plugin/src/crypto.js'
import { LIMITS, startRelay } from '../server/relay.js'
import { sleep, until, world } from './helpers.js'

const identity = () => { const me = crypto.newIdentity(); return { me, card: { id: crypto.idOf(me), box: me.box.x } } }
const contact = (p, name) => p.store.findContact(name)
const inbox = p => p.store.all(`SELECT text FROM messages WHERE direction = 'in' ORDER BY seq`).map(m => m.text)
const post = async (relay, me, path, body, headers) => {
  const text = JSON.stringify(body)
  return (await fetch(relay + path, { method: 'POST', body: text, headers: { authorization: crypto.signRequest(me, 'POST', path, text), ...headers } })).status
}

test('a message opens only for its recipient, only unmodified, only from its sender', () => {
  const a = identity(), b = identity(), eve = identity()
  const env = crypto.seal(a.me, b.card, { text: 'hello' })
  assert.deepEqual(crypto.open(b.me, a.card, env), { text: 'hello' })
  assert.ok(!JSON.stringify(env).includes('hello'))
  assert.throws(() => crypto.open(eve.me, a.card, env))
  const flip = s => (s[0] === 'A' ? 'B' : 'A') + s.slice(1)
  for (const field of ['id', 'from', 'to', 'eph', 'ct', 'sig'])
    assert.throws(() => crypto.open(b.me, a.card, { ...env, [field]: flip(env[field]) }), field)
  assert.throws(() => crypto.open(b.me, a.card, { ...env, ts: env.ts + 1 }))
  assert.throws(() => crypto.open(b.me, eve.card, { ...env, from: eve.card.id }), 'taken over by Eve')
})

test('strangers and removed contacts cannot write to a mailbox, nor contacts into each other\'s conversations', async t => {
  const w = world(t), relay = await w.relay()
  const [ann, bob, cat, eve] = ['ann', 'bob', 'cat', 'eve'].map(w.person)
  await w.pair(ann, bob)
  await w.pair(ann, cat)
  const toAnn = { id: ann.client.myId, box: ann.client.me.box.x }
  assert.equal(await post(relay, eve.client.me, '/v1/send', crypto.seal(eve.client.me, toAnn, { text: 'hi' })), 403)
  assert.equal(await post(relay, eve.client.me, '/v1/send', { ...crypto.seal(eve.client.me, toAnn, {}), from: bob.client.myId }), 403)

  t.mock.method(console, 'error', () => {})
  const { conversation } = await ann.client.send(contact(ann, 'bob'), { text: 'private', expectsReply: true, owner: 1 })
  assert.equal(await post(relay, cat.client.me, '/v1/send', crypto.seal(cat.client.me, toAnn, { conversation, text: 'as bob' })), 200)
  await bob.client.send(contact(bob, 'ann'), { text: 'before', expectsReply: true, owner: 1 })
  await ann.client.remove(contact(ann, 'bob'))
  await assert.rejects(bob.client.send(contact(bob, 'ann'), { text: 'after', expectsReply: true, owner: 1 }), /not accepting/)
  await ann.client.pull()
  assert.deepEqual(inbox(ann), [])
})

test('a dishonest relay cannot forge, alter or replay messages', async t => {
  const w = world(t), relay = await w.relay()
  const [ann, bob, eve] = ['ann', 'bob', 'eve'].map(w.person)
  await w.pair(ann, bob)
  const toAnn = { id: ann.client.myId, box: ann.client.me.box.x }
  const good = crypto.seal(bob.client.me, toAnn, { conversation: 'c_aaaaaaaaaaaa', text: 'real', expects_reply: true })
  const forged = { ...crypto.seal(eve.client.me, toAnn, { conversation: 'c_aaaaaaaaaaaa', text: 'forged' }), from: bob.client.myId }
  const item = (env, over = {}) => ({ kind: 'msg', sender: bob.client.myId, id: env.id, body: JSON.stringify(env), ...over })
  const realFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = realFetch })
  const items = [item(good), item(good), item(forged), item(good, { id: 'relabelled-to-replay' }),
    { kind: 'pair', sender: eve.client.myId, id: 'f'.repeat(64), body: 'x.y' }, { kind: 'msg', sender: bob.client.myId, id: 'x', body: 'null' }]
  globalThis.fetch = async url => Response.json(String(url).includes('/inbox') ? { items } : {})
  t.mock.method(console, 'error', () => {})
  await ann.client.pull()
  await ann.client.pull()
  assert.deepEqual(inbox(ann), ['real'])
  assert.equal(ann.store.contacts().length, 1)
})

test('neither a link nor a contact can point me2u at another server', async t => {
  const w = world(t), [ann, bob, eve] = ['ann', 'bob', 'eve'].map(w.person)
  await w.relay()
  const { link } = await ann.client.invite({ name: 'Ann' })
  const relay = await w.relay(), { link: bobs } = await bob.client.invite({ name: 'Bob' })
  const fetching = t.mock.method(globalThis, 'fetch')
  await assert.rejects(bob.client.join({ link }), /another me2u server/)
  assert.equal(fetching.mock.callCount(), 0)

  const { secret } = crypto.readInviteLink(bobs), card = crypto.sealCard(eve.client.me, secret, 'joiner', { name: 'Eve', relay: 'https://evil.example' })
  assert.equal(await post(relay, eve.client.me, '/v1/join', { slot: crypto.inviteSlot(secret), card }), 200)
  t.mock.method(console, 'error', () => {})
  await bob.client.pull()
  assert.deepEqual(bob.store.contacts(), [])
})

test('the relay rejects unsigned, stale, replayed, altered and oversized requests, and survives a malformed one', async t => {
  const w = world(t), relay = await w.relay({ key: 'letmein' }), base = relay.split('#')[0]
  const { me } = identity(), path = '/v1/inbox?wait=0', key = { 'x-me2u-key': 'letmein' }
  const status = async (headers, p = path, init = {}) => (await fetch(base + p, { headers, ...init })).status
  const authorization = crypto.signRequest(me, 'GET', path, '')
  assert.equal(await status({ authorization }), 401, 'no access key')
  assert.equal(await status({ authorization, ...key }), 200)
  assert.equal(await status({ authorization, ...key }), 401, 'replay')
  assert.equal(await status(key), 401)
  assert.equal(await status({ authorization: crypto.signRequest(me, 'GET', path, ''), ...key }, '/v1/inbox?wait=1'), 401)
  const now = Date.now
  Date.now = () => now() - 6 * 60_000
  const stale = crypto.signRequest(me, 'GET', path, '')
  Date.now = now
  assert.equal(await status({ authorization: stale, ...key }), 401)
  const big = 'x'.repeat(300 * 1024)
  assert.equal(await status({ authorization: crypto.signRequest(me, 'POST', '/v1/send', big), ...key }, '/v1/send', { method: 'POST', body: big }), 413)
  const { port } = new URL(base)
  assert.equal(await new Promise((resolve, reject) => http.get({ port, path: '//' }, res => resolve(res.resume().statusCode)).on('error', reject)), 400)
  const page = await fetch(base + '/join')
  assert.deepEqual([page.status, page.headers.get('content-type')], [200, 'text/html; charset=utf-8'], 'the page needs no key')
})

test('no single person can use up an open relay', async t => {
  const w = world(t), relay = await w.relay({ ipHeader: 'x-real-ip' })
  const [ann, bob] = ['ann', 'bob'].map(w.person)
  await w.pair(ann, bob)
  const message = () => crypto.seal(bob.client.me, contact(bob, 'ann'), {})
  const results = []
  for (let i = 0; i < 65; i++) results.push(await post(relay, bob.client.me, '/v1/send', message()))
  assert.deepEqual([results.filter(s => s === 200).length, results.at(-1)], [60, 429])

  // Making up new identities does not help: links and contacts are also counted per network address.
  const allow = from => post(relay, identity().me, '/v1/allow', { sender: ann.client.myId, allow: true }, { 'x-real-ip': from })
  for (let i = 0; i < 300; i++) assert.equal(await allow('2001:db8:1:2::' + i.toString(16)), 200)
  assert.equal(await allow('2001:db8:1:2:ffff::1'), 429)
  assert.equal(await allow('2001:db8:1:3::1'), 200)

  const { storage } = LIMITS
  t.after(() => { LIMITS.storage = storage })
  LIMITS.storage = 0
  assert.equal(await allow('10.0.0.1'), 507)
})

test('what the server has written reaches its database file, without the log that it goes into first', async t => {
  const w = world(t), dir = mkdtempSync(join(tmpdir(), 'me2u-relay-')), db = join(dir, 'relay.db'), { tidy } = LIMITS
  t.after(() => { LIMITS.tidy = tidy; rmSync(dir, { recursive: true, force: true }) })
  LIMITS.tidy = 50
  const relay = await w.relay({ db }), { me } = identity()
  for (let i = 0; i < 20; i++) assert.equal(await post(relay, me, '/v1/allow', { sender: identity().card.id, allow: true }), 200)
  await until(() => {
    fs.copyFileSync(db, join(dir, 'copy.db'))
    const copy = new DatabaseSync(join(dir, 'copy.db'))
    try { return copy.prepare('SELECT count(*) n FROM allow').get().n === 20 } catch { return false } finally { copy.close() }
  })
})

test('a message is with whoever waits for it before the disk has it, and its sender is told once it is safe', async t => {
  const w = world(t), dir = mkdtempSync(join(tmpdir(), 'me2u-relay-')), db = join(dir, 'relay.db'), slow = 700
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  await w.relay({ db })
  const [ann, bob] = ['ann', 'bob'].map(w.person), text = p => p.store.all(`SELECT text FROM messages WHERE direction = 'in' ORDER BY seq`).map(m => m.text)
  await w.pair(ann, bob)
  const real = fs.fsync
  t.after(() => { fs.fsync = real; syncBuiltinESMExports() })
  fs.fsync = (fd, done) => real(fd, err => setTimeout(done, slow, err)) // a disk that takes its time, as real ones do every now and then
  syncBuiltinESMExports()
  const send = async text => { const start = Date.now(), sent = await bob.client.send(contact(bob, 'ann'), { text, owner: 1 }); return { ...sent, took: Date.now() - start } }

  let waiting = ann.client.pull({ wait: 5 })
  await sleep(200)
  const start = Date.now(), sending = send('while Ann waits')
  await waiting
  assert.ok(Date.now() - start < slow / 2, `arrived after ${Date.now() - start} ms`)
  assert.deepEqual(text(ann), ['while Ann waits'])
  assert.ok((await sending).took < slow, 'Ann has it, so it is safe')
  assert.ok((await send('while Ann is away')).took >= slow, 'only the disk has it, so it has to be on the disk')
  await ann.client.pull()
  assert.deepEqual(text(ann), ['while Ann waits', 'while Ann is away'])

  // Woken by a message, a program may end before it has confirmed that. The sender hears that it was handed over all the same.
  const fetching = globalThis.fetch
  t.after(() => { globalThis.fetch = fetching })
  globalThis.fetch = (url, init) => String(url).endsWith('/v1/ack') ? new Promise(() => {}) : fetching(url, init)
  waiting = ann.client.pull({ wait: 5 })
  await sleep(200)
  const { messageId } = await send('and she is gone')
  await waiting
  const again = Date.now()
  assert.equal(await ann.client.pull({ wait: 1 }), 0, 'she does not get it again while that is still open')
  assert.ok(Date.now() - again > 900)
  assert.equal(await bob.client.collected(contact(bob, 'ann'), messageId), true)
  const { handedOver } = LIMITS, { now } = Date
  t.after(() => { Date.now = now })
  Date.now = () => now() + handedOver
  assert.equal(await bob.client.collected(contact(bob, 'ann'), messageId), false, 'but not for long without a confirmation')
  Date.now = now
  globalThis.fetch = fetching
  await w.reopen(ann).client.pull()
  assert.equal(await bob.client.collected(contact(bob, 'ann'), messageId), true)
  assert.deepEqual(text(ann), ['while Ann waits', 'while Ann is away', 'and she is gone'], 'and nothing arrives twice')
})

test('contacts, open links and waiting messages survive a restart', async t => {
  const w = world(t), dir = mkdtempSync(join(tmpdir(), 'me2u-relay-')), db = join(dir, 'relay.db')
  const stop = server => new Promise(r => { server.close(r); server.closeAllConnections() })
  let server = await startRelay({ port: 0, db })
  t.after(async () => { await stop(server); rmSync(dir, { recursive: true, force: true }) })
  const { port } = server.address(), restart = async () => { await stop(server); server = await startRelay({ port, db }) }
  const [ann, bob, cat] = ['ann', 'bob', 'cat'].map(w.person)
  w.use(`http://127.0.0.1:${port}`)
  await w.pair(ann, bob)
  const { link } = await ann.client.invite({ alias: 'cat' })
  await bob.client.send(contact(bob, 'ann'), { text: 'while you were away', owner: 1 })
  await restart()
  await ann.client.pull()
  assert.deepEqual(inbox(ann), ['while you were away'])
  await cat.client.join({ link, name: 'Cat' })
  await restart()
  await ann.client.pull()
  assert.deepEqual(ann.store.contacts().map(c => c.alias), ['bob', 'cat'])

  // Even if the server loses everything, whoever has collected mail before still gets what comes later.
  await sleep(100)
  await stop(server)
  server = await startRelay({ port })
  await w.pair(ann, w.person('dora'))
  assert.deepEqual(ann.store.contacts().map(c => c.alias), ['bob', 'cat', 'dora'])
})

test('repeating a request whose answer was lost does nothing twice', async t => {
  const w = world(t), [ann, bob] = ['ann', 'bob'].map(w.person), lost = new Set(), target = new URL(await w.relay())
  // Like a host's gateway while the relay wakes up: the first POST to each address gets through, but its answer doesn't.
  const gateway = http.createServer((req, res) => {
    const path = req.url.split('?')[0], lose = req.method === 'POST' && !lost.has(path) && lost.add(path)
    req.pipe(http.request({ host: target.hostname, port: target.port, method: req.method, path: req.url, headers: req.headers }, up => {
      if (lose) { up.resume(); return res.writeHead(502, { 'content-type': 'text/html' }).end('<h1>Application failed to respond</h1>') }
      res.writeHead(up.statusCode, up.headers); up.pipe(res)
    }))
  })
  await new Promise(r => gateway.listen(0, '127.0.0.1', r))
  t.after(() => new Promise(r => { gateway.close(r); gateway.closeAllConnections() }))
  w.use(`http://127.0.0.1:${gateway.address().port}`)
  await w.pair(ann, bob)
  assert.equal(ann.store.contacts().length, 1)
  await bob.client.send(contact(bob, 'ann'), { text: 'once', owner: 1 })
  await ann.client.pull()
  await ann.client.pull()
  assert.deepEqual(inbox(ann), ['once'])

  const { link } = await ann.client.groups.invite({ group: 'team', chat: 'a' }), { group } = await bob.client.groups.join({ link, chat: 'b' })
  await bob.client.groups.share(group, { text: 'once for all', chat: 'b' })
  await ann.client.groups.fetch(ann.client.groups.find('team'))
  assert.deepEqual(ann.store.all('SELECT n, text FROM posts').map(p => ({ ...p })), [{ n: 1, text: 'once for all' }])
  await bob.client.groups.leave(group)
  assert.deepEqual([bob.client.groups.all(), (await ann.client.groups.people(ann.client.groups.find('team'))).length], [[], 1])
  assert.deepEqual([...lost].sort(), ['/v1/ack', '/v1/allow', '/v1/group', '/v1/group/join', '/v1/group/leave', '/v1/group/link', '/v1/group/post', '/v1/invite', '/v1/join', '/v1/send'])
})
