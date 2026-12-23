import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeClient } from '../plugin/src/client.js'
import { startRelay } from '../plugin/src/relay.js'
import { openStore } from '../plugin/src/store.js'

export const src = name => new URL(`../plugin/src/${name}`, import.meta.url).pathname
const NODE = ['--disable-warning=ExperimentalWarning']

/** Everything a test opens, closed when it ends, including after a failure. */
export function world(t) {
  const cleanups = []
  t.after(async () => { for (const fn of cleanups.reverse()) await fn() })
  const w = {
    async relay(options = {}) {
      const server = await startRelay({ port: 0, ...options })
      cleanups.push(() => new Promise(r => { server.close(r); server.closeAllConnections() }))
      return `http://127.0.0.1:${server.address().port}${options.key ? '#' + options.key : ''}`
    },
    person(name) {
      const dir = mkdtempSync(join(tmpdir(), `me2u-${name}-`))
      const store = openStore(dir)
      cleanups.push(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
      return { name, dir, store, client: makeClient(store) }
    },
    async pair(relay, a, b) {
      const { code } = await a.client.invite({ name: a.name, relay })
      await b.client.join({ code, name: b.name })
      await a.client.pull()
    },
    /** A stand-in for a Claude process: long-lived, and the pid that hooks and MCP servers report. */
    session() {
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'])
      cleanups.push(() => child.kill('SIGKILL'))
      return child
    },
    mcp(person, session) {
      const child = spawn(process.execPath, [...NODE, src('mcp.js')], {
        env: { ...process.env, CLAUDE_CODE_ENTRYPOINT: 'cli', ME2U_HOME: person.dir, CLAUDE_PID: String(session.pid) }, stdio: ['pipe', 'pipe', 'inherit'],
      })
      cleanups.push(() => child.kill('SIGKILL'))
      const pending = new Map()
      let next = 1
      createInterface({ input: child.stdout }).on('line', line => {
        const m = JSON.parse(line)
        pending.get(m.id)?.(m); pending.delete(m.id)
      })
      const rpc = (method, params) => new Promise(resolve => {
        const id = next++
        pending.set(id, resolve)
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
      })
      return {
        rpc,
        async call(name, args = {}) {
          const { result, error } = await rpc('tools/call', { name, arguments: args })
          if (error) throw new Error(error.message)
          const body = result.content[0].text
          if (result.isError) throw new Error(body)
          return JSON.parse(body)
        },
      }
    },
    waiter(person, session, env = {}) {
      const child = spawn(process.execPath, [...NODE, src('wait.js')], {
        env: { ...process.env, CLAUDE_CODE_ENTRYPOINT: 'cli', ME2U_HOME: person.dir, CLAUDE_PID: String(session.pid), ...env },
      })
      cleanups.push(() => child.kill('SIGKILL'))
      let stderr = ''
      child.stderr.on('data', d => { stderr += d })
      const exit = new Promise(resolve => child.on('close', code => resolve({ code, stderr })))
      return { child, exit, within: ms => Promise.race([exit, new Promise(r => setTimeout(r, ms, 'still waiting').unref())]) }
    },
  }
  return w
}
export const sleep = ms => new Promise(r => setTimeout(r, ms))
export async function until(check, ms = 5000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (await check()) return
  throw new Error('timed out waiting')
}

/** Two people, each with a session and an MCP server, already connected. */
export async function pairOverMcp(w, relay) {
  const ann = w.person('ann'), bob = w.person('bob')
  const annSession = w.session(), bobSession = w.session()
  const a = w.mcp(ann, annSession), b = w.mcp(bob, bobSession)
  const { code } = await a.call('invite', { contact_name: 'Bob Smith', my_name: 'Ann', relay })
  const joined = await b.call('join', { code, my_name: 'Robert' })
  assert.equal(joined.connected_to, 'ann')
  const box = await a.call('inbox')
  assert.match(box.notices[0], /^bob-smith accepted your invite/)
  assert.ok(box.notices[0].endsWith(joined.safety_number))
  return { ann, bob, annSession, bobSession, a, b }
}
