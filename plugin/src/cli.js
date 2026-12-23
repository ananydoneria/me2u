#!/usr/bin/env node
// For people rather than Claude: connect from a terminal, read what was said, or run a relay.
import { spawnSync } from 'node:child_process'

const REPO = 'ananydoneria/me2u'
const USAGE = `me2u invite [name]     add me2u to Claude Code and get a link to send to someone
me2u join LINK         add me2u to Claude Code and connect with whoever sent you the link
me2u log [contact]     read your conversations
me2u relay [--port 8787] [--host 127.0.0.1] [--db relay.db] [--key SECRET]   run a relay`

const claude = (...args) => spawnSync('claude', args, { encoding: 'utf8', shell: process.platform === 'win32' })
function addPlugin() {
  const list = claude('plugin', 'list', '--json')
  if (list.error || list.status === 127) throw new Error('Claude Code was not found. Install it from https://claude.com/claude-code, then run this again.')
  const plugin = JSON.parse(list.stdout || '[]').find(p => p.id.startsWith('me2u@'))
  if (plugin && !plugin.enabled) claude('plugin', 'enable', plugin.id)
  if (plugin) return
  console.log('Adding me2u to Claude Code...')
  const { status, stdout, stderr } = claude('plugin', 'install', 'me2u', '--marketplace', REPO)
  if (status) throw new Error(`Claude Code could not add the plugin, so nothing was connected:\n${stderr || stdout}\nIf your Claude Code is old, update it with: claude update`)
}

const whatNow = who => `
In Claude Code you can now say:
  "Ask ${who}'s Claude what they are working on."
  "Listen for ${who} here."   in a chat that should answer ${who}'s questions

Your chats stay quiet otherwise: messages from ${who} wait until you ask for them.
The two Claudes message each other without asking you first. To approve every message, say "set ${who} to ask".
If Claude Code is already open, start a new chat.`

async function main() {
  const [major, minor] = process.versions.node.split('.').map(Number)
  if (major < 22 || (major === 22 && minor < 13)) throw new Error(`me2u needs Node.js 22.13 or newer, and this is ${process.version}. Get a newer one from https://nodejs.org, then run this again.`)
  process.removeAllListeners('warning') // Node calls its SQLite experimental; nobody running this needs to know
  const { parseArgs } = await import('node:util')
  const { setTimeout: sleep } = await import('node:timers/promises')
  const { inviteSlot, readInviteLink } = await import('./crypto.js')
  const { openStore, slug } = await import('./store.js')
  const { makeClient } = await import('./client.js')

  const { values, positionals: [command, ...rest] } = parseArgs({
    allowPositionals: true,
    options: { port: { type: 'string' }, host: { type: 'string' }, db: { type: 'string' }, key: { type: 'string' } },
  })
  if (command === 'invite') {
    addPlugin()
    const store = openStore(), client = makeClient(store)
    const { link, name } = await client.invite({ alias: slug(rest.join(' ')) || null })
    console.log(`\nSend this link privately to the person you want to connect with. It works once, for 7 days:\n\n  ${link}\n\nThey will see you as ${name}.`)
    if (!process.stdout.isTTY) return
    console.log('Waiting for them to connect. You can stop this with Ctrl+C: the link keeps working.')
    const slot = inviteSlot(readInviteLink(link).secret)
    while (store.get('SELECT 1 FROM invites WHERE slot = ?', slot)) await client.pull({ wait: 10 }).catch(() => sleep(5000))
    const news = store.get(`SELECT m.seq, p.name, p.alias FROM messages m JOIN contacts p ON p.id = m.contact WHERE m.direction = 'notice' ORDER BY m.seq DESC`)
    store.run(`UPDATE messages SET state = 'read' WHERE seq = ?`, news.seq) // told here, so no chat has to
    console.log(`\nConnected to ${news.name}.\n${whatNow(news.alias)}`)
  } else if (command === 'join') {
    const link = rest.join(' ')
    readInviteLink(link) // before anything is installed
    addPlugin()
    const { contact, name } = await makeClient(openStore()).join({ link })
    console.log(`\nConnected to ${contact.name}. They see you as ${name}.\n${whatNow(contact.alias)}`)
  } else if (command === 'relay') {
    const { startRelay } = await import('./relay.js'), env = process.env
    const port = Number(values.port ?? env.PORT ?? 8787), host = values.host ?? env.HOST ?? '127.0.0.1'
    const key = values.key ?? env.ME2U_RELAY_KEY ?? '', db = values.db ?? env.ME2U_RELAY_DB ?? 'relay.db'
    const ipHeader = env.ME2U_IP_HEADER ?? (env.RAILWAY_ENVIRONMENT ? 'x-real-ip' : '')
    const server = await startRelay({ port, host, key, db, ipHeader })
    console.log(`me2u relay listening on http://${host}:${port} (${key ? 'access key required' : 'open to anyone'})`)
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { server.close(); server.closeAllConnections() })
  } else if (command === 'log') {
    const store = openStore(), contact = rest[0] && store.findContact(rest[0])
    await makeClient(store).pull().catch(err => console.error(err.message)) // nothing may have collected new ones yet
    const printable = text => text.replace(/[^\P{C}\n\t]/gu, '')
    const rows = store.all(`
      SELECT m.*, c.topic, p.alias FROM messages m LEFT JOIN conversations c ON c.id = m.conversation
      LEFT JOIN contacts p ON p.id = m.contact WHERE m.direction != 'notice' AND (? IS NULL OR m.contact = ?) ORDER BY m.seq`,
      contact?.id ?? null, contact?.id ?? null)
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
