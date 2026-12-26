// The lasting connection to the relay, through a stand-in for the proxy that a host puts in front of it.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import http from 'node:http'
import http2 from 'node:http2'
import https from 'node:https'
import net from 'node:net'
import { createInterface } from 'node:readline'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openLine } from '../plugin/src/line.js'
import { file, sleep, until, world } from './helpers.js'

/** The proxy, and a program that talks to it: `ask(path)` resolves with the status, and how many connections there have been. */
async function setup(t, { modern = true } = {}) {
  const w = world(t), target = new URL(await w.relay()), dir = mkdtempSync(join(tmpdir(), 'me2u-line-')), [key, cert] = ['key', 'cert'].map(name => join(dir, `${name}.pem`))
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'], { stdio: 'ignore' })
  const p = { sockets: [], seen: [], links: [] }
  const forward = (req, res) => {
    p.seen.push(`${req.httpVersion} ${req.method} ${req.url.split('?')[0]}`)
    const headers = Object.fromEntries(Object.entries(req.headers).filter(([name]) => !name.startsWith(':')))
    req.pipe(http.request({ host: target.hostname, port: target.port, method: req.method, path: req.url, headers }, up => { res.writeHead(up.statusCode, { 'content-type': 'application/json' }); up.pipe(res) }))
  }
  const tls = { key: readFileSync(key), cert: readFileSync(cert) }, proxy = modern ? http2.createSecureServer(tls, forward) : https.createServer(tls, forward)
  proxy.on('secureConnection', socket => { p.sockets.push(socket); socket.on('error', () => {}) })
  await new Promise(r => proxy.listen(0, '127.0.0.1', r))
  // The network in between, where a link can go silent: both ends think that it still stands.
  const network = net.createServer(near => {
    const far = net.connect(proxy.address().port, '127.0.0.1'), link = { silent: false }
    p.links.push(link)
    for (const [from, to] of [[near, far], [far, near]]) from.on('data', data => { if (!link.silent) to.write(data) }).on('close', () => to.destroy()).on('error', () => {})
  })
  await new Promise(r => network.listen(0, '127.0.0.1', r))
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { openLine } from '${file('plugin/src/line.js')}'
    import * as c from '${file('plugin/src/crypto.js')}'
    import { createInterface } from 'node:readline'
    const me = c.newIdentity(), line = openLine('https://localhost:${network.address().port}')
    createInterface({ input: process.stdin }).on('line', async path => {
      const start = Date.now()
      const out = await line.request('GET', path, { body: '', signal: AbortSignal.timeout(20_000), sign: () => ({ authorization: c.signRequest(me, 'GET', path, '') }) }).then(r => r.status, e => e.code ?? e.name)
      console.log(JSON.stringify([path, out, Date.now() - start]))
    }).on('close', () => console.log('"done"'))`], { env: { ...process.env, NODE_EXTRA_CA_CERTS: cert }, stdio: ['pipe', 'pipe', 'inherit'] })
  const pending = new Map(), ended = new Promise(r => child.on('exit', code => r(code)))
  createInterface({ input: child.stdout }).on('line', l => { const m = JSON.parse(l); if (Array.isArray(m)) pending.get(m[0])?.(m) })
  t.after(async () => { child.kill('SIGKILL'); for (const s of p.sockets) s.destroy(); network.close(); await new Promise(r => proxy.close(r)); rmSync(dir, { recursive: true, force: true }) })
  return Object.assign(p, { child, ended, ask: path => new Promise(r => { pending.set(path, r); child.stdin.write(path + '\n') }) })
}

test('one connection carries everything, also while it waits for mail, and does not keep a finished program running', { timeout: 30_000 }, async t => {
  const p = await setup(t), waiting = p.ask('/v1/inbox?wait=2')
  await until(() => p.seen.length === 1)
  const [, status, took] = await p.ask('/v1/inbox?wait=0')
  assert.equal(status, 200)
  assert.ok(took < 500, `took ${took} ms`)
  assert.deepEqual([(await waiting)[1], p.sockets.length, p.seen], [200, 1, ['2.0 GET /v1/inbox', '2.0 GET /v1/inbox']])
  p.child.stdin.end()
  assert.equal(await Promise.race([p.ended, sleep(3000).then(() => 'still running')]), 0)
})

test('a connection that was cut, or has gone silent, is replaced without anyone noticing', { timeout: 40_000 }, async t => {
  const p = await setup(t)
  assert.equal((await p.ask('/v1/inbox?wait=0'))[1], 200)
  p.sockets[0].destroy() // the server restarted
  await sleep(200)
  assert.equal((await p.ask('/v1/inbox?a'))[1], 200)
  assert.equal(p.sockets.length, 2)
  await sleep(2100)
  p.links[1].silent = true // another network: nothing comes back any more, not even an error
  const [, status, took] = await p.ask('/v1/inbox?b')
  assert.equal(status, 200)
  assert.ok(took < 5000, `took ${took} ms`)
  assert.equal(p.sockets.length, 3)
})

test('nobody waits longer than they want to for a server that does not answer', { timeout: 30_000 }, async t => {
  const deaf = net.createServer(() => {})
  await new Promise(r => deaf.listen(0, '127.0.0.1', r))
  t.after(() => deaf.close())
  const start = Date.now(), line = openLine(`https://127.0.0.1:${deaf.address().port}`)
  await assert.rejects(line.request('GET', '/v1/inbox', { sign: () => ({}), body: '', signal: AbortSignal.timeout(400) }), { name: 'TimeoutError' })
  assert.ok(Date.now() - start < 1000, `waited ${Date.now() - start} ms`)
})

test('a server without such connections is used in the ordinary way', { timeout: 30_000 }, async t => {
  const p = await setup(t, { modern: false })
  assert.deepEqual([(await p.ask('/v1/inbox?wait=0'))[1], (await p.ask('/v1/inbox?a'))[1]], [200, 200])
  assert.deepEqual([p.seen, p.links.length], [['1.1 GET /v1/inbox', '1.1 GET /v1/inbox'], 2], 'one try, and then the ordinary one, which is used again')
})
