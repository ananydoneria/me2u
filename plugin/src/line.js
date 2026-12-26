// The connection to a relay. Setting one up takes two round trips before the first byte of a message is on its way. So each
// process keeps one, which carries waiting for mail and everything else at the same time (HTTP/2), and uses it again for as long
// as it has proven to be alive. Where there is no such connection to be had, plain fetch does the job: on a relay in the local
// network, for example, or behind a proxy.
import http2 from 'node:http2'
import tls from 'node:tls'

const CHECK_MS = 15_000   // how often an open connection has to prove that it is alive
const ANSWER_MS = 3000    // how long it has for that. It won't after the computer slept or changed networks
const FRESH_MS = 2000     // after this, it is checked again while it is used
const CONNECT_MS = 10_000
const WARM_MS = 10 * 60_000 // how long it is kept for the next message

/** The same promise, but no longer than the caller is ready to wait. */
const orAbort = (promise, signal) => new Promise((resolve, reject) => {
  const stop = () => reject(signal.reason)
  signal.addEventListener('abort', stop, { once: true })
  promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop))
})

/** `base` is the address of the relay. */
export function openLine(base) {
  const { protocol, hostname, port, pathname } = new URL(base)
  let session, connecting, checks, alive = 0, used = 0, busy = 0
  let plain = protocol === 'https:' ? 0 : Infinity // until when only fetch is used

  function drop(which) {
    if (session === which) { session = undefined; clearInterval(checks) }
    which.destroy()
  }
  function check(which) {
    const late = setTimeout(() => drop(which), ANSWER_MS)
    which.ping(err => { clearTimeout(late); if (!err) alive = Date.now() })
  }
  /** Resolves with undefined if the other end does not speak HTTP/2. */
  const connect = () => connecting ??= new Promise((resolve, reject) => {
    const socket = tls.connect({ host: hostname, port: Number(port) || 443, servername: hostname, ALPNProtocols: ['h2', 'http/1.1'] })
    const late = setTimeout(() => socket.destroy(Object.assign(new Error('no answer'), { code: 'ETIMEDOUT' })), CONNECT_MS)
    socket.setNoDelay(true) // a message is sent at once, however small
    socket.once('error', err => { clearTimeout(late); reject(err) })
    socket.once('secureConnect', () => {
      clearTimeout(late)
      if (socket.alpnProtocol !== 'h2') { plain = Infinity; socket.destroy(); return resolve() }
      if (session) drop(session)
      const opened = session = http2.connect(base, { createConnection: () => socket })
      opened.on('error', () => {}).on('goaway', () => drop(opened)).on('close', () => drop(opened))
      opened.unref() // it must not keep a program running that has nothing left to do
      alive = Date.now()
      checks = setInterval(() => !busy && Date.now() - used > WARM_MS ? drop(opened) : check(opened), CHECK_MS).unref()
      resolve(opened)
    })
  }).finally(() => { connecting = undefined })

  const over = (which, method, path, headers, body, signal) => new Promise((resolve, reject) => {
    const request = which.request({ ':method': method, ':path': pathname.replace(/\/$/, '') + path, ...headers }, { endStream: !body, signal })
    let status, text = ''
    if (!busy++) which.ref()
    request.setEncoding('utf8')
    request.on('response', answer => { status = answer[':status']; alive = Date.now() }).on('data', part => { text += part })
    request.on('error', reject).on('close', () => {
      if (!--busy) which.unref()
      if (status && !request.errored) resolve({ status, text })
      else reject(Object.assign(new Error('connection lost'), { code: 'ECONNRESET' }))
    })
    if (body) request.end(body)
  })

  return {
    /** `sign` makes the headers, anew for every try, because the relay takes each signature only once. */
    async request(method, path, { sign, body, signal }) {
      used = Date.now()
      if (session && Date.now() - alive < CHECK_MS + ANSWER_MS) {
        if (Date.now() - alive > FRESH_MS) check(session)
        try { return await over(session, method, path, sign(), body, signal) } catch (err) { if (signal.aborted) throw err } // it was dead after all
      }
      if (Date.now() > plain) {
        const fresh = await orAbort(connect().catch(() => undefined), signal) // without a way through, fetch says why, or knows another
        if (fresh) return over(fresh, method, path, sign(), body, signal)
      }
      const answer = await fetch(base + path, { method, body: body || undefined, redirect: 'error', signal, headers: sign() })
      plain = Math.max(plain, Date.now() + WARM_MS) // this way works, and the other one didn't
      return { status: answer.status, text: await answer.text() }
    },
  }
}
