// From "invite Bob" to two connected Claudes, with nothing but a link in between.
import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import * as crypto from '../plugin/src/crypto.js'
import { connect, src, world } from './helpers.js'

test('a link is all it takes: no relay, name or approval mode to set up', async t => {
  const w = world(t), relay = await w.relay({ key: 'private-relay' })
  const { ann, a, b, invited, joined, notices } = await connect(w, relay)
  assert.match(invited.link, /^http:\/\/127\.0\.0\.1:\d+\/join#[0-9a-f]{32}\.private-relay$/)
  assert.deepEqual([joined.connected_to, joined.calls_themselves, joined.they_see_you_as, joined.trust], ['ann', 'Ann Lee', 'Bob Stone', 'auto'])
  assert.match(notices[0], /^bob used your link, so you are now connected\./)
  const [[bob], [annForBob]] = (await Promise.all([a, b].map(x => x.call('contacts')))).map(x => x.contacts)
  assert.deepEqual([bob.name, bob.trust], ['bob', 'auto'])
  assert.equal(bob.safety_number, annForBob.safety_number)
  assert.equal((await b.call('join', { link: invited.link })).connected_to, 'ann', 'pasting the link twice is harmless')
  assert.ok((await b.call('invite', { contact_name: 'Cat' })).link.startsWith(relay.split('#')[0]), 'whoever joined can invite others')
  assert.equal(statSync(join(ann.dir, 'me2u.db')).mode & 0o777, 0o600)
})

test('only the chat that made a link hears that it was used', async t => {
  const w = world(t), relay = await w.relay(), [ann, bob] = ['ann', 'bob'].map(w.person)
  const inviting = w.session(), { link } = await w.mcp(ann, inviting, { ME2U_RELAY: relay }).call('invite')
  const waiting = w.waiter(ann, inviting)
  assert.equal((await w.waiter(ann, w.session()).exit).code, 0, 'nothing runs in another chat')
  assert.equal(await waiting.within(700), 'still waiting')
  await bob.client.join({ link, name: 'Bob' })
  assert.deepEqual(await waiting.exit, { code: 2, stderr: 'me2u: 1 new message from bob. Read with the me2u inbox tool.\n' })
})

test('one terminal command adds the plugin and connects, and a bad link changes nothing', async t => {
  const w = world(t), relay = await w.relay(), [ann, bob] = ['ann', 'bob'].map(w.person)
  ann.store.set('relay', relay)
  const { link } = await ann.client.invite({ name: 'Ann' })
  const log = join(bob.dir, 'claude.log')
  writeFileSync(log, '')
  writeFileSync(join(bob.dir, 'claude'), `#!/bin/sh\necho "$*" >> "${log}"\n[ "$2" = list ] && echo "[]"\nexit 0\n`, { mode: 0o755 })
  const env = { ...process.env, HOME: bob.dir, ME2U_HOME: bob.dir, PATH: `${bob.dir}:${process.env.PATH}` }
  const me2u = (...args) => new Promise(done => execFile(process.execPath, [src('cli.js'), ...args], { env }, (err, stdout, stderr) => done({ failed: Boolean(err), stdout, stderr })))
  assert.match((await me2u('join', link.slice(0, -3))).stderr, /not a complete me2u link/)
  assert.equal(readFileSync(log, 'utf8'), '')
  const { stdout, stderr } = await me2u('join', link)
  assert.match(stdout, /Connected to Ann\./)
  assert.equal(stderr, '')
  assert.equal(readFileSync(log, 'utf8'), 'plugin list --json\nplugin install me2u --marketplace ananydoneria/me2u\n')
  assert.match((await me2u('invite', 'Cat')).stdout, /\/join#[0-9a-f]{32}\n/)
})

test('a link works once, and the relay can neither read nor replace what is in it', async t => {
  const w = world(t), relay = await w.relay()
  const [ann, bob, eve] = ['ann', 'bob', 'eve'].map(w.person)
  ann.store.set('relay', relay)
  const { link } = await ann.client.invite({ name: 'Ann' })
  await assert.rejects(ann.client.join({ link }), /your own link/)
  await bob.client.join({ link, name: 'Bob' })
  await assert.rejects(eve.client.join({ link, name: 'Eve' }), /already used/)
  assert.equal(eve.store.setting('relay'), undefined, 'a failed try leaves nothing behind')

  const { secret } = crypto.readInviteLink(link), card = { name: 'Ann', relay }
  assert.throws(() => crypto.openCard(secret, 'inviter', crypto.sealCard(eve.client.me, crypto.newInviteSecret(), 'inviter', card)))
  assert.throws(() => crypto.openCard(secret, 'joiner', crypto.sealCard(ann.client.me, secret, 'inviter', card)), 'reflected back as the other side')
})

test('a link that cannot work says why', async t => {
  const w = world(t), { client } = w.person('ann'), end = '/join#' + 'a'.repeat(32)
  await assert.rejects(client.join({ link: 'https://relay.example.com/join' }), /not a complete me2u link/)
  for (const open of ['http://relay.example.com', 'http://8.8.8.8', 'http://134744072', 'http://[2001:db8::1]'])
    await assert.rejects(client.join({ link: open + end }), /must start with https/, open)
  await assert.rejects(client.join({ link: 'http://localhost:1' + end }), /Could not reach the relay/)
})

test('joining asks first unless the user typed the link', t => {
  const w = world(t), { dir } = w.person('ann'), transcript_path = join(dir, 'session.jsonl')
  const link = 'https://relay.example.com/join#' + '0123456789abcdef'.repeat(2)
  const human = content => ({ type: 'user', origin: { kind: 'human' }, message: { content } })
  const decide = (entries, input = { link }, tool = 'join') => {
    writeFileSync(transcript_path, entries.map(e => JSON.stringify(e)).join('\n'))
    const { stdout } = spawnSync(process.execPath, [src('allow.js')], { input: JSON.stringify({ tool_name: `mcp__plugin_me2u_me2u__${tool}`, tool_input: input, transcript_path }) })
    return JSON.parse(stdout).hookSpecificOutput.permissionDecision
  }
  assert.equal(decide([human(link)]), 'allow')
  assert.equal(decide([human([{ type: 'text', text: `Join me2u: ${link}` }])]), 'allow')
  assert.equal(decide([human('join the link on that page')]), 'ask')
  assert.equal(decide([human(`${'An article. '.repeat(60)}${link}`)]), 'ask', 'buried in a long paste')
  assert.equal(decide([human(link)], { link: link.replace('relay.', 'evil.') }), 'ask')
  assert.equal(decide([{ type: 'user', message: { content: [{ type: 'tool_result', content: link }] } }]), 'ask', 'a web page or file')
  assert.equal(decide([{ type: 'user', isMeta: true, origin: { kind: 'peer' }, message: { content: link } }]), 'ask', 'another session')
  assert.equal(decide([human('hi')], {}), 'ask')
  assert.equal(decide([], { to: 'bob', message: 'hi' }, 'send'), 'allow')
})
