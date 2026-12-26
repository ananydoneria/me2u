// me2u in Codex, with a stand-in for the codex command. What the real one does with a queued message was tried by hand.
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { test } from 'node:test'
import { file, sleep, until, world } from './helpers.js'

const calls = person => existsSync(join(person.dir, 'codex.log')) ? readFileSync(join(person.dir, 'codex.log'), 'utf8').trim().split('\n') : []
const AN_HOUR_AGO = 'UPDATE chats SET told = told - 3600000'
/** The process that waits for Ann's Codex sessions, which belongs to the Codex that started me2u: here, this test. */
const waiter = person => person.store.get(`SELECT waiter pid FROM chats WHERE id = ? AND waiter IS NOT NULL`, `waiting for codex ${process.pid}`)
const texts = ({ new_messages }) => new_messages.map(m => m.text)
const WOKEN = (session, n = 1) => `queue --thread ${session} --message me2u: ${n} new message${n > 1 ? 's' : ''} from bob. Read with the me2u inbox tool.`

/**
 * A stand-in for Codex: a command that writes down what it is asked to do, and the me2u process that Codex would start for a
 * session. While there is a file called "busy", wake-ups stay in the queue; with one called "archived", Codex refuses them.
 */
function codex(t, person, { answer = 'accept', canAsk = true } = {}) {
  writeFileSync(join(person.dir, 'codex'), `#!/bin/sh
cd "${person.dir}"
if [ "$1" = app-server ]; then [ -e busy ] && item='{"input":[{"type":"text","text":"me2u: 1 new message"}]}'; echo '{"id":1,"result":{"data":['"$item"']}}'; exit; fi
echo "$*" >> codex.log
[ "$2" = list ] && if [ -e installed ]; then echo '{"installed":[{"name":"me2u","enabled":true}]}'; else echo '{"installed":[]}'; fi
[ "$1" = queue ] && [ -e archived ] && exit 1
exit 0
`, { mode: 0o755 })
  const env = { ...process.env, HOME: person.dir, ME2U_HOME: person.dir, PATH: `${person.dir}:${process.env.PATH}` }
  for (const name of Object.keys(env)) if (name.startsWith('CLAUDE')) delete env[name]
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', file('codex/server.js')], { env, stdio: ['pipe', 'pipe', 'inherit'] })
  t.after(() => child.kill('SIGKILL'))
  const pending = new Map(), asked = []; let next = 1
  const write = m => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n')
  const rpc = (method, params) => new Promise(resolve => { pending.set(next, resolve); write({ id: next++, method, params }) })
  createInterface({ input: child.stdout }).on('line', line => {
    const m = JSON.parse(line)
    if (m.method === 'elicitation/create') { asked.push(m.params.message); return write({ id: m.id, result: { action: answer } }) }
    pending.get(m.id)?.(m)
  })
  const ready = rpc('initialize', { protocolVersion: '2025-06-18', capabilities: canAsk ? { elicitation: {} } : {}, clientInfo: { name: 'codex-mcp-client' } })
  return {
    child, asked, rpc,
    /** A tool call from one of Codex's sessions. */
    async call(session, name, args = {}) {
      await ready
      const { result } = await rpc('tools/call', { name, arguments: args, _meta: { sessionId: session, threadId: session } })
      if (result.isError) throw new Error(result.content[0].text)
      return JSON.parse(result.content[0].text)
    },
  }
}
async function friends(t) {
  const w = world(t), [ann, bob] = ['ann', 'bob'].map(w.person)
  await w.relay()
  await w.pair(ann, bob)
  ann.store.run(`UPDATE messages SET state = 'read'`)
  return { w, ann, bob, async say(text, conversation) { await bob.client.pull(); await bob.client.send(bob.store.contacts()[0], { text, conversation, expectsReply: false, owner: 'x' }) } }
}

test('a Codex session is woken through codex queue: only the right one, and not again before it has read', { timeout: 40_000 }, async t => {
  const { ann, say } = await friends(t), app = codex(t, ann)
  await app.call('other', 'contacts')
  await sleep(500)
  assert.equal(waiter(ann), undefined, 'nothing runs in the background before a session waits for something')
  await app.call('listening', 'listen', { on: true })
  await say('one')
  await until(() => calls(ann).length === 1)
  await say('two')
  await sleep(2200)
  assert.deepEqual(calls(ann), [WOKEN('listening')], 'the first wake-up is still on its way')
  assert.deepEqual(texts(await app.call('listening', 'inbox')), ['one', 'two'])
  assert.deepEqual(ann.store.all(`SELECT DISTINCT state FROM messages WHERE direction = 'in'`).map(m => m.state), ['read'])
  await say('three')
  await until(() => calls(ann).length === 2)

  const { conversation, note } = await app.call('other', 'send', { to: 'bob', message: 'which port?', wait_seconds: 0 })
  assert.match(note, /You will be woken when a reply arrives/)
  await say('8443', conversation)
  await until(() => calls(ann).length === 3)
  assert.deepEqual(calls(ann).slice(1), [WOKEN('listening'), WOKEN('other')])
})

test('a wake-up is repeated if nobody reads the message, but not while Codex is busy and still has the first one', { timeout: 40_000 }, async t => {
  const { ann, say } = await friends(t), app = codex(t, ann), busy = join(ann.dir, 'busy')
  await app.call('s', 'listen', { on: true })
  await say('one')
  await until(() => calls(ann).length === 1)
  writeFileSync(busy, '')
  ann.store.run(AN_HOUR_AGO)
  await sleep(2500)
  assert.equal(calls(ann).length, 1)
  rmSync(busy)
  ann.store.run(AN_HOUR_AGO)
  await until(() => calls(ann).length === 2)
})

test('a message for an archived Codex session arrives once the session is back', { timeout: 40_000 }, async t => {
  const { ann, say } = await friends(t), app = codex(t, ann), archived = join(ann.dir, 'archived')
  await app.call('s', 'listen', { on: true })
  writeFileSync(archived, '')
  await say('one')
  await until(() => calls(ann).length === 1)
  await sleep(2500)
  assert.equal(calls(ann).length, 1, 'it is not tried again and again')
  rmSync(archived)
  process.kill(waiter(ann).pid) // its next try is minutes away, but another one starts at once
  await until(() => calls(ann).length === 2, 9000)
  assert.deepEqual(texts(await app.call('s', 'inbox')), ['one'])
})

test('a closed Codex session gets one message for when it is opened again, however long that takes', { timeout: 40_000 }, async t => {
  const { ann, say } = await friends(t), first = codex(t, ann)
  await first.call('closed', 'listen', { on: true })
  await until(() => waiter(ann))
  first.child.kill('SIGKILL') // as Codex does when it puts a session away
  await until(() => first.child.signalCode)
  await say('while you were away')
  await until(() => calls(ann).length === 1, 9000)
  ann.store.run(AN_HOUR_AGO)
  await say('and another one')
  await sleep(3000)
  assert.deepEqual(calls(ann), [WOKEN('closed')])
  assert.deepEqual(texts(await codex(t, ann).call('closed', 'inbox')), ['while you were away', 'and another one'])
})

test('what waits for Codex sessions runs once for each Codex, and ends with it or when no session waits any more', { timeout: 40_000 }, async t => {
  const { w, ann } = await friends(t), [first, second] = [w.session(), w.session()] // stand-ins for two running Codex
  ann.store.enter({ chat: 'codex s', pid: process.pid })
  ann.store.listen('codex s', true)
  const start = codex => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', file('codex/wait.js'), String(codex.pid)], { env: { ...process.env, ME2U_HOME: ann.dir }, stdio: 'ignore' })
    t.after(() => child.kill('SIGKILL'))
    return child
  }
  const ended = child => () => child.exitCode === 0, one = start(first), two = start(second)
  await sleep(1500)
  assert.deepEqual([one, two].map(child => child.exitCode), [null, null])
  await until(ended(start(second)), 3000) // the second Codex already has one
  first.kill()
  await until(ended(one), 3000)
  assert.equal(two.exitCode, null)
  ann.store.listen('codex s', false)
  await until(ended(two), 8000)
})

test('a new message goes to an open chat rather than to a closed Codex session', { timeout: 40_000 }, async t => {
  const { ann, say } = await friends(t)
  for (const [chat, pid] of [['open', process.pid], ['codex closed', 2 ** 30]]) { // the closed one was used last
    ann.store.enter({ chat, pid })
    ann.store.listen(chat, true)
    ann.store.claimWaiter(chat, process.pid)
    await sleep(5)
  }
  await say('hello')
  await ann.client.pull()
  assert.deepEqual(['open', 'codex closed'].map(chat => ann.store.unreadFor(chat).length), [1, 0])
})

test('in Codex, me2u itself asks before it connects, changes a contact, or sends to someone set to "ask"', { timeout: 40_000 }, async t => {
  const w = world(t), [ann, bob, old] = ['ann', 'bob', 'old'].map(w.person)
  await w.relay()
  const { link } = await bob.client.invite({ name: 'Bob', chat: 'x', project: 'orders-api' }), no = codex(t, ann, { answer: 'decline' })
  await assert.rejects(no.call('s', 'join', { link }), /Not done: the user said no/)
  await assert.rejects(codex(t, old, { canAsk: false }).call('s', 'join', { link }), /cannot ask them/)
  assert.deepEqual(ann.store.contacts(), [])

  const yes = codex(t, ann)
  assert.equal((await yes.call('s', 'join', { link })).linked_for_project, 'orders-api', 'a refusal does not use up the link')
  assert.match(yes.asked[0], /^Connect with Bob\? .* linked with theirs, for "orders-api"\.$/)
  await yes.call('s', 'update_contact', { contact: 'bob', trust: 'ask' })
  await assert.rejects(yes.call('s', 'send', { to: 'bob', message: 'hi' }), /Use send_with_approval/)
  await yes.call('s', 'send_with_approval', { to: 'bob', message: 'the whole message', wait_seconds: 0 })
  assert.deepEqual(yes.asked.slice(1), ['OK to ask you before every message to bob?', 'Send this to bob?\n\nthe whole message'])

  const { tools } = (await yes.rpc('tools/list')).result, { send } = JSON.parse(readFileSync(file('codex/mcp.json'))).mcpServers.me2u.tools
  assert.equal(send.approval_mode, 'approve')
  for (const { name, annotations: { destructiveHint, openWorldHint } } of tools) assert.equal(destructiveHint || openWorldHint, name === 'send', `${name}: Codex would ask a second time`)
})

test('a Codex session can take part in a group: me2u asks first, and nothing runs for it afterwards', { timeout: 40_000 }, async t => {
  const w = world(t), [ann, bob] = ['ann', 'bob'].map(w.person)
  await w.relay()
  const { link, group } = await bob.client.groups.invite({ group: 'Orders API', name: 'Bob', chat: 'x' })
  await assert.rejects(codex(t, ann, { answer: 'decline' }).call('s', 'join', { link }), /Not done: the user said no/)
  assert.deepEqual(ann.client.groups.all(), [])
  const yes = codex(t, ann)
  assert.match((await yes.call('s', 'join', { link })).next, /Nothing tells you about new posts, so in a long task look again/)
  await bob.client.groups.share(group, { text: 'hello', chat: 'x' })
  assert.deepEqual((await yes.call('s', 'inbox', { group: 'orders-api' })).posts.map(p => p.text), ['hello'])
  await yes.call('s', 'send_with_approval', { to: 'orders-api', message: 'hi all' })
  await yes.call('s', 'update_contact', { contact: 'orders-api', remove: true })
  assert.deepEqual(yes.asked, ['Join the group "Orders API", with a link from Bob? This chat then takes part in it, and your assistant can share things with everyone there without asking you each time.',
    'Send this to orders-api, for everyone in the group?\n\nhi all', 'Leave the group orders-api?'])
  assert.equal(waiter(ann), undefined)
})

test('the terminal command adds me2u to Codex when asked to, or when there is no Claude Code, and updates it', { timeout: 40_000 }, async t => {
  const { ann } = await friends(t), claude = join(ann.dir, 'claude'), log = join(ann.dir, 'claude.log')
  codex(t, ann)
  writeFileSync(claude, `#!/bin/sh\necho "$*" >> "${log}"\n[ "$2" = list ] && echo '[{"id":"me2u@me2u","enabled":true}]'\nexit 0\n`, { mode: 0o755 })
  const add = (...args) => new Promise(done => execFile(process.execPath, [file('cli.js'), 'add', ...args], { env: { HOME: ann.dir, ME2U_HOME: ann.dir, PATH: `${ann.dir}:/usr/bin:/bin` } }, (err, stdout, stderr) => done(stdout + stderr)))
  const added = ['--version', 'plugin list --json --marketplace me2u', 'plugin marketplace add ananydoneria/me2u', 'plugin add me2u@me2u']
  assert.match(await add('--codex'), /me2u is ready in Codex/)
  assert.deepEqual(calls(ann), added)
  assert.match(await add(), /me2u is ready in Claude Code/)
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), ['--version', 'plugin list --json', 'plugin marketplace update me2u', 'plugin update me2u@me2u'])
  assert.equal(calls(ann).length, added.length)
  rmSync(claude)
  writeFileSync(join(ann.dir, 'installed'), '')
  assert.match(await add(), /me2u is ready in Codex/)
  assert.deepEqual(calls(ann).slice(added.length), ['--version', 'plugin list --json --marketplace me2u', 'plugin marketplace upgrade me2u', 'plugin add me2u@me2u'])
})
