// Everything cryptographic lives here, built only on node:crypto.
//
// Identity  = an Ed25519 key (signs, and its public half *is* your id) + an X25519 key (receives).
// Message   = fresh X25519 key per message -> HKDF -> AES-256-GCM, then signed by the sender.
// Invite    = a link holding a random secret. The relay sees only a slot name derived from it.
// Group     = one random key that all members hold. A link carries it, sealed; posts are encrypted with it and signed by the writer.
import * as c from 'node:crypto'

const b64 = buf => Buffer.from(buf).toString('base64url')
const raw = str => Buffer.from(str, 'base64url')
const publicKey = (crv, x) => c.createPublicKey({ key: { kty: 'OKP', crv, x }, format: 'jwk' })
const privateKey = (crv, { x, d }) => c.createPrivateKey({ key: { kty: 'OKP', crv, x, d }, format: 'jwk' })
const derive = (secret, salt, info, length) => Buffer.from(c.hkdfSync('sha256', secret, salt, info, length))

export const randomId = (bytes = 16) => b64(c.randomBytes(bytes))

/** A 32-byte key in its one canonical spelling, so the same key can never appear under two ids. */
export const isKey = x => typeof x === 'string' && /^[\w-]{43}$/.test(x) && b64(raw(x)) === x

export function newIdentity() {
  const make = type => {
    const { x, d } = c.generateKeyPairSync(type).privateKey.export({ format: 'jwk' })
    return { x, d }
  }
  return { sign: make('ed25519'), box: make('x25519') }
}
export const idOf = me => me.sign.x

const sign = (me, text) => b64(c.sign(null, Buffer.from(text), privateKey('Ed25519', me.sign)))
const verify = (id, text, sig) =>
  isKey(id) && typeof sig === 'string' && c.verify(null, Buffer.from(text), publicKey('Ed25519', id), raw(sig))

function encrypt(key, iv, aad, text) {
  const cipher = c.createCipheriv('aes-256-gcm', key, iv).setAAD(Buffer.from(aad))
  return b64(Buffer.concat([cipher.update(text, 'utf8'), cipher.final(), cipher.getAuthTag()]))
}
function decrypt(key, iv, aad, ct) {
  const buf = raw(ct)
  if (buf.length < 16) throw new Error('ciphertext too short')
  const d = c.createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 }).setAAD(Buffer.from(aad))
  d.setAuthTag(buf.subarray(-16))
  return Buffer.concat([d.update(buf.subarray(0, -16)), d.final()]).toString('utf8')
}

// --- messages ---------------------------------------------------------------------------------

const header = e => ['me2u/1/msg', e.id, e.from, e.to, e.ts, e.eph].join('\n')
function messageKey(shared, eph, box) {
  const k = derive(shared, Buffer.concat([raw(eph), raw(box)]), 'me2u/1/msg', 44)
  return [k.subarray(0, 32), k.subarray(32)]
}

export function seal(me, to, body) {
  const pair = c.generateKeyPairSync('x25519')
  const env = {
    id: randomId(), from: idOf(me), to: to.id, ts: Date.now(),
    eph: pair.publicKey.export({ format: 'jwk' }).x,
  }
  const shared = c.diffieHellman({ privateKey: pair.privateKey, publicKey: publicKey('X25519', to.box) })
  env.ct = encrypt(...messageKey(shared, env.eph, to.box), header(env), JSON.stringify(body))
  env.sig = sign(me, header(env) + '\n' + env.ct)
  return env
}

/** Throws unless `env` was written by `contact`, for us, and is unmodified. */
export function open(me, contact, env) {
  if (env.from !== contact.id || env.to !== idOf(me)) throw new Error('misaddressed message')
  if (!isKey(env.eph) || typeof env.ct !== 'string') throw new Error('malformed message')
  if (!verify(contact.id, header(env) + '\n' + env.ct, env.sig)) throw new Error('bad signature')
  const shared = c.diffieHellman({
    privateKey: privateKey('X25519', me.box), publicKey: publicKey('X25519', env.eph),
  })
  return JSON.parse(decrypt(...messageKey(shared, env.eph, me.box.x), header(env), env.ct))
}

// --- invites ----------------------------------------------------------------------------------

export const newInviteSecret = () => c.randomBytes(16).toString('hex')
export const inviteSlot = secret => derive(secret, '', 'me2u/1/invite-slot', 32).toString('hex')
const inviteKey = secret => derive(secret, '', 'me2u/1/invite-key', 32)
/** The conversation between the two chats that a project link joins. Both sides work it out from the link. */
export const linkedConversation = secret => `c_${b64(derive(secret, '', 'me2u/1/linked-chats', 9))}`

// https://relay/join#secret[-kind][.access key]. Browsers never send what follows the # to a server, so opening the
// link shows the relay's instructions page without telling the relay the secret. The kind is for that page: a "chat" link joins
// two chats, and a "group" link brings a chat into a group, so both have to be pasted into one.
export function inviteLink(relay, secret, kind = '') {
  const [base, key] = relay.split('#')
  return `${base}/join#${secret}${kind && `-${kind}`}${key ? `.${key}` : ''}`
}
/** Finds the link in whatever text it was sent with. */
export function readInviteLink(text) {
  const m = /(https?:\/\/[^\s#<>"'`]+)\/join#([0-9a-f]{32})(?:-(chat|group))?(?:\.([\w-]+))?/.exec(String(text ?? ''))
  if (!m) throw new Error('That is not a complete me2u link. It looks like https://…/join#… and everything after the # is needed.')
  return { relay: m[4] ? `${m[1]}#${m[4]}` : m[1], secret: m[2], forGroup: m[3] === 'group' }
}

/** A signed "business card", readable only with the invite secret. `role` stops one side's card being echoed back. */
export function sealCard(me, secret, role, { name, relay, project, group }) {
  const card = JSON.stringify({ name, relay, project, group, id: idOf(me), box: me.box.x })
  const iv = c.randomBytes(12)
  const text = JSON.stringify({ card, sig: sign(me, `me2u/1/card\n${role}\n${card}`) })
  return `${b64(iv)}.${encrypt(inviteKey(secret), iv, role, text)}`
}
export function openCard(secret, role, sealed) {
  const [iv, ct] = String(sealed).split('.')
  const { card, sig } = JSON.parse(decrypt(inviteKey(secret), raw(iv), role, ct))
  const parsed = JSON.parse(card)
  if (!isKey(parsed.id) || !isKey(parsed.box)) throw new Error('malformed card')
  if (!verify(parsed.id, `me2u/1/card\n${role}\n${card}`, sig)) throw new Error('bad card signature')
  return parsed
}

// --- groups -----------------------------------------------------------------------------------

export const newGroup = () => ({ id: randomId(), key: randomId(32) })
/** What a member's card is sealed with and for: nobody outside the group can read it, and it fits no other group. */
export const memberCard = group => [group.key, `member of ${group.id}`]

const postHeader = e => ['me2u/1/post', e.group, e.id, e.from, e.ts].join('\n')
function postKey(key, id) {
  const k = derive(raw(key), raw(id), 'me2u/1/post', 44)
  return [k.subarray(0, 32), k.subarray(32)]
}
export function sealPost(me, group, body) {
  const env = { group: group.id, id: randomId(), from: idOf(me), ts: Date.now() }
  env.ct = encrypt(...postKey(group.key, env.id), postHeader(env), JSON.stringify(body))
  env.sig = sign(me, postHeader(env) + '\n' + env.ct)
  return env
}
/** Throws unless `env` was written by the member it names, for this group, and is unmodified. */
export function openPost(group, env) {
  if (env.group !== group.id || typeof env.ct !== 'string') throw new Error('malformed post')
  if (!verify(env.from, postHeader(env) + '\n' + env.ct, env.sig)) throw new Error('bad signature')
  return JSON.parse(decrypt(...postKey(group.key, env.id), postHeader(env), env.ct))
}

/** The same 30 digits on both sides, if and only if both hold each other's real keys. */
export function safetyNumber(a, b) {
  const both = [a.id + a.box, b.id + b.box].sort().join('\n')
  const n = BigInt('0x' + c.createHash('sha256').update('me2u/1/safety\n' + both).digest('hex')) % 10n ** 30n
  return n.toString().padStart(30, '0').match(/.{5}/g).join(' ')
}

// --- relay requests ---------------------------------------------------------------------------

const requestText = (method, path, ts, nonce, body) =>
  ['me2u/1/relay', method, path, ts, nonce, c.createHash('sha256').update(body).digest('hex')].join('\n')

export function signRequest(me, method, path, body) {
  const ts = Date.now(), nonce = randomId(12)
  return `me2u ${idOf(me)}.${ts}.${nonce}.${sign(me, requestText(method, path, ts, nonce, body))}`
}
export function verifyRequest(auth, method, path, body) {
  const m = /^me2u ([\w-]{43})\.(\d{13})\.([\w-]{16})\.([\w-]{86})$/.exec(auth ?? '')
  if (!m || !verify(m[1], requestText(method, path, m[2], m[3], body), m[4])) return null
  return { id: m[1], ts: Number(m[2]), nonce: m[3] }
}
export const sameSecret = (a, b) => {
  const h = s => c.createHash('sha256').update(String(s)).digest()
  return c.timingSafeEqual(h(a), h(b))
}
