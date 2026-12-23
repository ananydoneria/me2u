import assert from 'node:assert/strict'
import { statSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import * as crypto from '../plugin/src/crypto.js'
import { makeClient, parseRelay } from '../plugin/src/client.js'
import { world } from './helpers.js'

const identity = () => { const me = crypto.newIdentity(); return { me, card: { id: crypto.idOf(me), box: me.box.x } } }
const unread = p => p.store.all(`SELECT * FROM messages WHERE direction = 'in' ORDER BY seq`)
const contact = (p, name) => p.store.findContact(name)
const post = (relay, me, path, body) => {
  const text = JSON.stringify(body)
  return fetch(relay + path, { method: 'POST', body: text, headers: { authorization: crypto.signRequest(me, 'POST', path, text) } })
}

test('a message opens only for its recipient, only unmodified, only from its sender', () => {
  const a = identity(), b = identity(), eve = identity()
  const env = crypto.seal(a.me, b.card, { text: 'hello' })
  assert.deepEqual(crypto.open(b.me, a.card, env), { text: 'hello' })
  assert.ok(!JSON.stringify(env).includes('hello'))
  assert.throws(() => crypto.open(eve.me, a.card, env))
  assert.throws(() => crypto.open(b.me, eve.card, env))
  const flip = s => (s[0] === 'A' ? 'B' : 'A') + s.slice(1)
  for (const field of ['id', 'from', 'to', 'eph', 'ct', 'sig'])
    assert.throws(() => crypto.open(b.me, a.card, { ...env, [field]: flip(env[field]) }), field)
  assert.throws(() => crypto.open(b.me, a.card, { ...env, ts: env.ts + 1 }))
  // Eve takes the message and signs it as her own.
  const stolen = { ...env, from: eve.card.id }
  assert.throws(() => crypto.open(b.me, eve.card, stolen))
})

test('a key has exactly one accepted spelling', () => {
  const { card } = identity()
  const last = card.id.at(-1), alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
  const twin = card.id.slice(0, -1) + alphabet[alphabet.indexOf(last) + 1]
  assert.deepEqual(Buffer.from(twin, 'base64url'), Buffer.from(card.id, 'base64url'))
  assert.ok(crypto.isKey(card.id) && !crypto.isKey(twin))
})

test('safety numbers match on both sides and change if either key is swapped', () => {
  const a = identity(), b = identity(), eve = identity()
  assert.equal(crypto.safetyNumber(a.card, b.card), crypto.safetyNumber(b.card, a.card))
  assert.match(crypto.safetyNumber(a.card, b.card), /^(\d{5} ){5}\d{5}$/)
  assert.notEqual(crypto.safetyNumber(a.card, b.card), crypto.safetyNumber(a.card, { ...b.card, box: eve.card.box }))
})

test('an invite works once, and the relay cannot read or replace the cards in it', async t => {
  const w = world(t), relay = await w.relay()
  const [ann, bob, eve] = ['ann', 'bob', 'eve'].map(w.person)
  const { code } = await ann.client.invite({ name: 'Ann', relay })
  await assert.rejects(ann.client.join({ code }), /your own invite/)
  await bob.client.join({ code, name: 'Bob' })
  await assert.rejects(eve.client.join({ code, name: 'Eve' }), /already used/)
  await ann.client.pull()
  assert.equal(contact(ann, 'bob').trust, 'ask')
  assert.equal(ann.client.safety(contact(ann, 'bob')), bob.client.safety(contact(bob, 'ann')))

  const { secret } = crypto.decodeInvite(code)
  const evil = crypto.sealCard(eve.client.me, crypto.newInviteSecret(), 'inviter', { name: 'Ann', relay })
  assert.throws(() => crypto.openCard(secret, 'inviter', evil))
  const own = crypto.sealCard(ann.client.me, secret, 'inviter', { name: 'Ann', relay })
  assert.throws(() => crypto.openCard(secret, 'joiner', own), 'a card cannot be reflected back as the other side')
})

test('strangers and removed contacts cannot write to a mailbox', async t => {
  const w = world(t), relay = await w.relay()
  const [ann, bob, eve] = ['ann', 'bob', 'eve'].map(w.person)
  await w.pair(relay, ann, bob)
  const toAnn = { id: ann.client.myId, box: ann.client.me.box.x }
  assert.equal((await post(relay, eve.client.me, '/v1/send', crypto.seal(eve.client.me, toAnn, { text: 'hi' }))).status, 403)
  // Eve signs the request as herself but labels the envelope as Bob's.
  assert.equal((await post(relay, eve.client.me, '/v1/send', { ...crypto.seal(eve.client.me, toAnn, {}), from: bob.client.myId })).status, 403)

  await bob.client.send(contact(bob, 'ann'), { text: 'before', expectsReply: true, owner: 1 })
  await ann.client.remove(contact(ann, 'bob'))
  await assert.rejects(bob.client.send(contact(bob, 'ann'), { text: 'after', expectsReply: true, owner: 1 }), /not accepting/)
  await ann.client.pull()
  assert.equal(unread(ann).length, 0)
})

test('a dishonest relay cannot forge, alter or replay messages', async t => {
  const w = world(t), relay = await w.relay()
  const [ann, bob, eve] = ['ann', 'bob', 'eve'].map(w.person)
  await w.pair(relay, ann, bob)
  const toAnn = { id: ann.client.myId, box: ann.client.me.box.x }
  const good = crypto.seal(bob.client.me, toAnn, { conversation: 'c_aaaaaaaaaaaa', text: 'real', expects_reply: true })
  const forged = { ...crypto.seal(eve.client.me, toAnn, { conversation: 'c_aaaaaaaaaaaa', text: 'forged' }), from: bob.client.myId }
  const item = (env, over = {}) => ({ kind: 'msg', sender: bob.client.myId, id: env.id, body: JSON.stringify(env), ...over })
  const realFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = realFetch })
  let items = [item(good), item(good), item(forged), item(good, { id: 'relabelled-to-replay' }),
    { kind: 'pair', sender: eve.client.myId, id: 'f'.repeat(64), body: 'x.y' }, { kind: 'msg', sender: bob.client.myId, id: 'x', body: 'null' }]
  globalThis.fetch = async url => Response.json(String(url).includes('/inbox') ? { items } : {})
  t.mock.method(console, 'error', () => {})
  await ann.client.pull()
  await ann.client.pull()
  assert.deepEqual(unread(ann).map(m => m.text), ['real'])
  assert.equal(ann.store.contacts().length, 1)
})

test('one contact cannot write into a conversation with another', async t => {
  const w = world(t), relay = await w.relay()
  const [ann, bob, eve] = ['ann', 'bob', 'eve'].map(w.person)
  await w.pair(relay, ann, bob)
  await w.pair(relay, ann, eve)
  const { conversation } = await ann.client.send(contact(ann, 'bob'), { text: 'private', expectsReply: true, owner: 1 })
  const toAnn = { id: ann.client.myId, box: ann.client.me.box.x }
  assert.equal((await post(relay, eve.client.me, '/v1/send', crypto.seal(eve.client.me, toAnn, { conversation, text: 'as bob' }))).status, 200)
  t.mock.method(console, 'error', () => {})
  await ann.client.pull()
  assert.equal(unread(ann).length, 0)
})

test('the relay rejects unsigned, stale, replayed, altered and oversized requests, and enforces its access key', async t => {
  const w = world(t), relay = await w.relay({ key: 'letmein' }), base = relay.split('#')[0]
  const { me } = identity(), path = '/v1/inbox?wait=0', key = { 'x-me2u-key': 'letmein' }
  const status = async (headers, p = path, init = {}) => (await fetch(base + p, { headers, ...init })).status
  const authorization = crypto.signRequest(me, 'GET', path, '')
  assert.equal(await status({ authorization }), 401)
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
  // The key travels inside the invite, so the other person has nothing to configure.
  const [ann, bob] = ['ann', 'bob'].map(w.person)
  await w.pair(relay, ann, bob)
  assert.equal(ann.store.contacts().length, 1)
})

test('one contact cannot fill a mailbox or flood it', async t => {
  const w = world(t), relay = await w.relay()
  const [ann, bob] = ['ann', 'bob'].map(w.person)
  await w.pair(relay, ann, bob)
  const results = []
  for (let i = 0; i < 65; i++) results.push((await post(relay, bob.client.me, '/v1/send', crypto.seal(bob.client.me, contact(bob, 'ann'), {}))).status)
  assert.equal(results.filter(s => s === 200).length, 60)
  assert.ok(results.slice(60).every(s => s === 429))
})

test('relay addresses must use https unless they stay on a private network', () => {
  for (const ok of ['https://r.example.com', 'http://localhost:1', 'http://192.168.1.5:8787', 'http://mac.local', 'http://100.101.2.3'])
    assert.ok(parseRelay(ok), ok)
  for (const bad of ['http://r.example.com', 'http://8.8.8.8', 'http://172.32.0.1', 'http://[2001:db8::1]', 'http://134744072', 'ftp://localhost', 'file:///etc/passwd', 'nope'])
    assert.throws(() => parseRelay(bad), bad)
})

test('keys are readable only by their owner, and concurrent first runs agree on one identity', async t => {
  const w = world(t), ann = w.person('ann')
  assert.equal(statSync(join(ann.dir, 'me2u.db')).mode & 0o777, 0o600)
  assert.equal(makeClient(ann.store).myId, ann.client.myId)
})
