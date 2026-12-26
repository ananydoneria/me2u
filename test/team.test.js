// A link made for a project joins one chat of yours with one chat of a teammate's, and leaves every other chat alone.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import * as crypto from '../plugin/src/crypto.js'
import { file, world } from './helpers.js'

const texts = ({ new_messages }) => new_messages.map(m => m.text)
/** Ann and Bob, each with two open chats. */
async function office(t) {
  const w = world(t), relay = await w.relay(), [ann, bob] = ['ann', 'bob'].map(w.person)
  const chat = person => { const session = w.session(); return { session, ...w.mcp(person, session), listener: (event = 'used') => w.waiter(person, session, {}, event) } }
  const team = async (from, to) => {
    const { link } = await from.call('invite', { contact_name: 'Bob', my_name: 'Ann', project: 'orders-api' })
    const joined = await to.call('join', { link, my_name: 'Bob' })
    return { link, joined }
  }
  return { w, relay, ann, bob, team, annChat: chat(ann), annOther: chat(ann), bobChat: chat(bob), bobOther: chat(bob) }
}

test('a project link joins the chat that made it with the chat it is pasted into, and disturbs no other', { timeout: 40_000 }, async t => {
  const { team, annChat, annOther, bobChat, bobOther } = await office(t)
  const { link, joined } = await team(annChat, bobChat)
  assert.match(link, /\/join#[0-9a-f]{32}-chat$/)
  assert.deepEqual([joined.connected_to, joined.linked_for_project], ['ann', 'orders-api'])
  assert.deepEqual(await annChat.listener().exit, { code: 2, stderr: 'me2u: 1 new message from bob. Read with the me2u inbox tool.\n' })
  assert.match((await annChat.call('inbox')).notices[0], /^bob has joined\. This chat is now linked with bob's chat for "orders-api"/)

  // Nobody said "listen", and only the two linked chats hear each other.
  const bobHears = bobChat.listener()
  assert.equal((await bobOther.listener().exit).code, 0, 'nothing runs in the other chat')
  await annChat.call('send', { to: 'bob', message: 'I take the API, you take the UI', expects_reply: false })
  assert.equal((await bobHears.exit).code, 2)
  const [message] = (await bobChat.call('inbox')).new_messages
  assert.deepEqual([message.from, message.from_linked_chat, message.text], ['ann', 'orders-api', 'I take the API, you take the UI'])
  await bobChat.call('send', { message: 'fine', expects_reply: false }) // who else could be meant?
  assert.equal((await annChat.listener().exit).code, 2)

  const elsewhere = await annOther.call('inbox', { everything: true })
  assert.deepEqual(texts(elsewhere), [], 'asking for messages in another chat does not take them away')
  assert.match(elsewhere.for_linked_chats[0], /^1 for "orders-api" with bob: another open chat is on it/)
  assert.deepEqual(texts(await annChat.call('inbox')), ['fine'])

  const stillThere = bobChat.listener()
  await annOther.call('send', { to: 'bob', message: 'about something else', expects_reply: false })
  assert.equal(await stillThere.within(1500), 'still waiting', 'other chats do not reach the linked one')
  assert.deepEqual(texts(await bobOther.call('inbox', { everything: true })), ['about something else'])
  for (let i = 0; i < 45; i++) await annChat.call('send', { to: 'bob', message: `step ${i}`, conversation: 'orders-api', expects_reply: false })

  const seen = await annOther.call('inbox', { conversation: 'orders-api' })
  assert.deepEqual([seen.messages.at(-1).from, seen.messages.at(-1).text], ['you', 'step 44'])
  assert.equal(texts(await bobChat.call('inbox')).length, 45)
  await bobOther.call('inbox', { conversation: 'orders-api' })
  await annChat.call('send', { to: 'bob', message: 'one more', expects_reply: false })
  await bobOther.call('inbox', { conversation: 'orders-api' })
  assert.deepEqual(texts(await bobChat.call('inbox')), ['one more'], 'reading along elsewhere takes nothing away')
})

test('a linked project can move to another chat, and ends when its user says so', { timeout: 40_000 }, async t => {
  const { team, annChat, annOther, bobChat, bobOther } = await office(t)
  const { link } = await team(annChat, bobChat)
  await annChat.call('inbox')
  const tell = (from, to, message) => from.call('send', { to, message, expects_reply: false })
  const linked = async chat => (await chat.call('contacts')).linked_projects.map(p => `${p.project} with ${p.with}: ${p.linked_chat}`)

  assert.equal((await annOther.call('listen', { on: true, project: 'Orders-API' })).linked_for_project, 'orders-api')
  await bobOther.call('join', { link }) // Bob pastes the same link into another chat
  await tell(annOther, 'bob', 'from the new chat')
  assert.deepEqual([texts(await bobChat.call('inbox')), texts(await bobOther.call('inbox'))], [[], ['from the new chat']])
  await tell(bobOther, 'ann', 'got it')
  assert.deepEqual([texts(await annChat.call('inbox')), texts(await annOther.call('inbox'))], [[], ['got it']])
  assert.deepEqual([await linked(annOther), await linked(annChat)], [['orders-api with bob: this chat'], ['orders-api with bob: another open chat']])
  assert.equal((await annChat.listener().exit).code, 0)

  await annOther.call('listen', { on: false })
  await tell(bobOther, 'ann', 'are you still there?')
  assert.equal((await annOther.listener().exit).code, 0)
  assert.match((await annOther.call('inbox', { everything: true })).for_linked_chats[0], /^1 for "orders-api" with bob: they wait until/)
  assert.equal((await annChat.call('listen', { on: true, project: 'orders-api' })).waiting_messages, 1)
  assert.deepEqual(texts(await annChat.call('inbox')), ['are you still there?'])
  await assert.rejects(annChat.call('listen', { on: true, project: 'something else' }), /no project called "something else". Projects: "orders-api" with bob/)
  await annChat.call('update_contact', { contact: 'bob', remove: true })
  assert.equal((await annChat.listener().exit).code, 0, 'nothing listens for someone who was removed')
})

test('a project link never links by halves: not in a terminal, and not with a me2u that is too old', { timeout: 40_000 }, async t => {
  const { w, relay, ann, bob, annChat, bobChat } = await office(t), eve = w.person('eve')
  const { link } = await annChat.call('invite', { project: 'orders-api' })
  writeFileSync(join(eve.dir, 'claude'), '#!/bin/sh\n[ "$2" = list ] && echo "[]"\nexit 0\n', { mode: 0o755 })
  const env = { ...process.env, HOME: eve.dir, ME2U_HOME: eve.dir, PATH: `${eve.dir}:${process.env.PATH}` }
  const { err, stdout } = await new Promise(done => execFile(process.execPath, [file('cli.js'), 'join', link], { env }, (err, stdout) => done({ err, stdout })))
  assert.equal(err, null)
  assert.match(stdout, /joins two chats, to work on "orders-api" together\.\n\nPaste it into the Claude Code chat of yours/)
  assert.equal((await bobChat.call('join', { link, my_name: 'Bob' })).linked_for_project, 'orders-api', 'the terminal left the link unused')
  await annChat.call('inbox')

  const second = await annChat.call('invite', { project: 'orders-api' }), { secret } = crypto.readInviteLink(second.link), old = w.person('old').client
  const text = JSON.stringify({ slot: crypto.inviteSlot(secret), card: crypto.sealCard(old.me, secret, 'joiner', { name: 'Olga', relay }) })
  assert.equal((await fetch(relay + '/v1/join', { method: 'POST', body: text, headers: { authorization: crypto.signRequest(old.me, 'POST', '/v1/join', text) } })).status, 200)
  assert.match((await annChat.call('inbox')).notices[0], /^olga used your link, so you are connected, but the two chats are not linked: olga's me2u is too old/)
  assert.deepEqual(ann.store.projects().map(p => p.alias), ['bob'])
})

test('when the user asks for their messages, those meant for this very chat come first and are marked', { timeout: 40_000 }, async t => {
  const { team, annChat, annOther, bobChat } = await office(t)
  await team(annChat, bobChat)
  await annChat.call('inbox') // hears that Bob joined
  await annOther.call('send', { to: 'bob', message: 'for whoever looks', wait_seconds: 0 })
  await annChat.call('send', { to: 'bob', message: 'for this chat', wait_seconds: 0 })
  const found = await bobChat.call('inbox', { everything: true })
  assert.deepEqual(found.new_messages.map(m => [m.text, m.for_this_chat]), [['for this chat', true], ['for whoever looks', undefined]])
})
