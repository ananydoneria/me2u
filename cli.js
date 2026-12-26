#!/usr/bin/env node
// For people rather than their assistants: connect from a terminal, read what was said, or run a relay.
import { spawnSync } from 'node:child_process'
import { homedir } from 'node:os'

const REPO = 'ananydoneria/me2u'
const USAGE = `me2u invite [name]     add me2u to Claude Code and get a link to send to someone
me2u join LINK         add me2u to Claude Code and connect with whoever sent you the link
                       (a link for a project or a group is then pasted into the chat that should join)
me2u add               only add me2u to Claude Code, or update it
me2u log [name]        read your conversations, or what was shared in a group
me2u relay [--port 8787] [--host 127.0.0.1] [--db relay.db] [--key SECRET]   run a relay

Without Claude Code on this computer, me2u is added to Codex. With --codex it always is.`

const run = (command, ...args) => spawnSync(command, args, { encoding: 'utf8', shell: process.platform === 'win32' })
const works = command => { const { error, status } = run(command, '--version'); return !error && status === 0 }
const must = (app, { status, stdout, stderr }) => {
  if (status) throw new Error(`${app.name} could not add or update the plugin, so nothing was connected:\n${stderr || stdout}\nIf your ${app.name} is old, update it with: ${app.update}`)
}
const CLAUDE = {
  name: 'Claude Code', chat: 'chat', where: '', update: 'claude update', commands: ['claude'],
  add(claude, update) {
    const plugin = JSON.parse(run(claude, 'plugin', 'list', '--json').stdout || '[]').find(p => p.id.startsWith('me2u@'))
    if (plugin && !plugin.enabled) run(claude, 'plugin', 'enable', plugin.id)
    if (plugin && !update) return
    console.log(`${plugin ? 'Updating me2u in' : 'Adding me2u to'} Claude Code...`)
    const steps = plugin ? [['marketplace', 'update', plugin.id.split('@')[1]], ['update', plugin.id]] : [['install', 'me2u', '--marketplace', REPO]]
    for (const step of steps) must(this, run(claude, 'plugin', ...step))
  },
}
const CODEX = {
  name: 'Codex', chat: 'session', where: ' It has to run on this computer: Cloud chats in the ChatGPT app cannot use me2u.', update: 'codex update',
  commands: ['codex', ...['/Applications', `${homedir()}/Applications`].map(dir => `${dir}/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex`)],
  add(codex, update) {
    // Only me2u's own marketplace: the whole list also comes from OpenAI's server, and takes minutes when that is slow to answer.
    const plugin = JSON.parse(run(codex, 'plugin', 'list', '--json', '--marketplace', 'me2u').stdout || '{}').installed?.find(p => p.name === 'me2u')
    if (plugin?.enabled && !update) return
    console.log(`${plugin ? 'Updating me2u in' : 'Adding me2u to'} Codex...`)
    for (const step of [plugin ? ['marketplace', 'upgrade', 'me2u'] : ['marketplace', 'add', REPO], ['add', 'me2u@me2u']]) must(this, run(codex, 'plugin', ...step))
  },
}
/** Adds the plugin to the app this person uses, or updates it there, and returns that app. */
function addPlugin(codex, update) {
  for (const app of codex ? [CODEX] : [CLAUDE, CODEX]) {
    const command = app.commands.find(works)
    if (command) { app.add(command, update); return app }
  }
  throw new Error(codex ? 'Codex was not found. Install it from https://developers.openai.com/codex, then run this again.'
    : 'Neither Claude Code nor Codex was found. Install Claude Code from https://claude.com/claude-code or Codex from https://developers.openai.com/codex, then run this again.')
}

const whatNow = (who, { name, chat, where }) => `
In ${name} you can now say:
  "Ask ${who}'s assistant what it is working on."
  "Listen for ${who} here."   in a ${chat} that should answer ${who}'s questions
  "Team up with ${who} on this project."   to link that ${chat} with one of theirs

Your ${chat}s stay quiet otherwise: messages from ${who} wait until you ask for them.
Your two assistants message each other without asking you first. To approve every message, say "set ${who} to ask".
If ${name} is already open, start a new ${chat}.${where}`

/** Loads nothing of the plugin but its cryptography, which is all that the Docker image holds. */
async function relay({ port, host, db, key }) {
  const { startRelay } = await import('./server/relay.js'), env = process.env
  port = Number(port ?? env.PORT ?? 8787)
  host ??= env.HOST ?? '127.0.0.1'
  key ??= env.ME2U_RELAY_KEY ?? ''
  const server = await startRelay({
    port, host, key, db: db ?? env.ME2U_RELAY_DB ?? 'relay.db',
    ipHeader: env.ME2U_IP_HEADER ?? (env.RAILWAY_ENVIRONMENT ? 'x-real-ip' : ''),
  })
  console.log(`me2u relay listening on http://${host}:${port} (${key ? 'access key required' : 'open to anyone'})`)
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { server.close(); server.closeAllConnections() })
}

async function main() {
  const [major, minor] = process.versions.node.split('.').map(Number)
  if (major < 22 || (major === 22 && minor < 13)) throw new Error(`me2u needs Node.js 22.13 or newer, and this is ${process.version}. Get a newer one from https://nodejs.org, then run this again.`)
  process.removeAllListeners('warning') // Node calls its SQLite experimental; nobody running this needs to know
  const { parseArgs } = await import('node:util')
  const { values, positionals: [command, ...rest] } = parseArgs({
    allowPositionals: true,
    options: { port: { type: 'string' }, host: { type: 'string' }, db: { type: 'string' }, key: { type: 'string' }, codex: { type: 'boolean' } },
  })
  if (command === 'relay') return relay(values)

  const { setTimeout: sleep } = await import('node:timers/promises')
  const { inviteSlot, readInviteLink } = await import('./plugin/src/crypto.js')
  const { openStore, slug } = await import('./plugin/src/store.js')
  const { makeClient } = await import('./plugin/src/client.js')
  if (command === 'invite') {
    const app = addPlugin(values.codex)
    const store = openStore(), client = makeClient(store)
    const { link, name } = await client.invite({ alias: slug(rest.join(' ')) || null })
    console.log(`\nSend this link privately to the person you want to connect with. It works once, for 7 days:\n\n  ${link}\n\nThey will see you as ${name}.`)
    if (!process.stdout.isTTY) return
    console.log('Waiting for them to connect. You can stop this with Ctrl+C: the link keeps working.')
    const slot = inviteSlot(readInviteLink(link).secret)
    while (store.get('SELECT 1 FROM invites WHERE slot = ?', slot)) await client.pull({ wait: 10 }).catch(() => sleep(5000))
    const news = store.get(`SELECT m.seq, p.name, p.alias FROM messages m JOIN contacts p ON p.id = m.contact WHERE m.direction = 'notice' ORDER BY m.seq DESC`)
    store.run(`UPDATE messages SET state = 'read' WHERE seq = ?`, news.seq) // told here, so no chat has to
    console.log(`\nConnected to ${news.name}.\n${whatNow(news.alias, app)}`)
  } else if (command === 'join') {
    const link = rest.join(' ')
    const { relay, forGroup } = readInviteLink(link) // before anything is installed
    process.env.ME2U_RELAY ||= relay // whoever runs this command has chosen the server in their link
    const app = addPlugin(values.codex, forGroup) // a me2u that is already there may be too old for groups
    const client = makeClient(openStore())
    if (forGroup) {
      const { title, from } = await client.groups.join({ link })
      return console.log(`
me2u is ready. This link${from ? ` from ${from}` : ''} is for the group "${title}".

Paste it into each ${app.name} ${app.chat} of yours that should take part:

  ${link}

If that ${app.chat} is already open, close it and open it again first, so that it finds this version of me2u.${app.where}`)
    }
    const { contact, name, unused, project, from } = await client.join({ link })
    if (unused || project) return console.log(`
me2u is ready. This link${from ? ` from ${from}` : ''} joins two chats, to work on "${project}" together.

Paste it into the ${app.name} ${app.chat} of yours that should join:

  ${link}

If that ${app.chat} is already open, close it and open it again first, so that it finds me2u.`)
    console.log(`\nConnected to ${contact.name}. They see you as ${name}.\n${whatNow(contact.alias, app)}`)
  } else if (command === 'add') {
    const { name, chat, where } = addPlugin(values.codex, true)
    console.log(`me2u is ready in ${name}. If it is already open, start a new ${chat} there.${where}`)
  } else if (command === 'log') {
    const store = openStore(), client = makeClient(store), { groups } = client
    const printable = text => text.replace(/[^\P{C}\n\t]/gu, '')
    const group = rest[0] && groups.find(rest[0]), contact = rest[0] && !group && store.findContact(rest[0])
    if (group) {
      await groups.fetch(group).catch(err => console.error(err.message))
      const posts = groups.latest(group, -1) // all of them
      for (const p of posts) console.log(`\n${new Date(p.ts).toLocaleString()}  ${p.n}. ${p.sender === client.myId ? 'you' : groups.nameOf(group, p.sender)}${p.topic ? `  [${printable(p.topic)}]` : ''}\n${printable(p.text)}`)
      if (!posts.length) console.log('Nothing has been shared yet.')
      return
    }
    try { while (await client.pull()); } catch (err) { console.error(err.message) } // nothing may have collected new ones yet
    const rows = store.all(`
      SELECT m.*, c.topic, p.alias FROM messages m LEFT JOIN conversations c ON c.id = m.conversation
      LEFT JOIN contacts p ON p.id = m.contact WHERE m.direction != 'notice' AND (? IS NULL OR m.contact = ?) ORDER BY m.seq`,
      contact ? contact.id : null, contact ? contact.id : null)
    for (const m of rows) {
      const name = m.alias ?? 'removed contact'
      const how = m.direction === 'in' ? `${name} -> you` : `you -> ${name}${m.auto ? '' : ' (you approved this)'}`
      console.log(`\n${new Date(m.ts).toLocaleString()}  ${how}${m.topic ? `  [${printable(m.topic)}]` : ''}\n${printable(m.text)}`)
    }
    if (!rows.length) console.log('No messages yet.')
  } else {
    console.log(USAGE)
    process.exitCode = command ? 1 : 0
  }
}
main().catch(err => { console.error(err.message); process.exitCode = 1 })
