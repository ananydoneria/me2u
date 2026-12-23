#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
// For people rather than Claude: run a relay, or read what the two Claudes said to each other.
import { parseArgs } from 'node:util'
import { startRelay } from './relay.js'
import { openStore } from './store.js'

const USAGE = `me2u relay [--port 8787] [--host 127.0.0.1] [--db relay.db] [--key SECRET]   run a relay
me2u log [contact]                                                          read your conversations`

const printable = text => text.replace(/[^\P{C}\n\t]/gu, '')

try {
  const { values, positionals: [command, who] } = parseArgs({
    allowPositionals: true,
    options: { port: { type: 'string' }, host: { type: 'string' }, db: { type: 'string' }, key: { type: 'string' } },
  })
  if (command === 'relay') {
    const env = process.env
    const port = Number(values.port ?? env.PORT ?? 8787), host = values.host ?? env.HOST ?? '127.0.0.1'
    const key = values.key ?? env.ME2U_RELAY_KEY ?? ''
    const server = await startRelay({ port, host, key, db: values.db ?? env.ME2U_RELAY_DB ?? 'relay.db' })
    console.log(`me2u relay listening on http://${host}:${port}${key ? ' (access key required)' : ''}`)
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { server.close(); server.closeAllConnections() })
  } else if (command === 'log') {
    const store = openStore()
    const contact = who && store.findContact(who)
    const rows = store.all(`
      SELECT m.*, c.topic, p.alias FROM messages m LEFT JOIN conversations c ON c.id = m.conversation
      LEFT JOIN contacts p ON p.id = m.contact WHERE m.direction != 'notice' AND (? IS NULL OR m.contact = ?) ORDER BY m.seq`,
      contact?.id ?? null, contact?.id ?? null)
    for (const m of rows) {
      const name = m.alias ?? 'removed contact'
      const how = m.direction === 'in' ? `${name} -> you` : `you -> ${name}${m.auto ? ' (sent without asking)' : ''}`
      console.log(`\n${new Date(m.ts).toLocaleString()}  ${how}${m.topic ? `  [${printable(m.topic)}]` : ''}\n${printable(m.text)}`)
    }
    if (!rows.length) console.log('No messages yet.')
  } else {
    console.log(USAGE)
    process.exitCode = command ? 1 : 0
  }
} catch (err) {
  console.error(err.message)
  process.exitCode = 1
}
