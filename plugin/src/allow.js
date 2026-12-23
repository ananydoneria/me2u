// PreToolUse hook: which me2u tools run without a permission prompt.
//
// Reading your own mail needs none, nor does choosing where it arrives, nor making a link, which does nothing until you
// give it to someone.
// Sending needs none either: the send tool itself refuses unless that contact is set to "auto".
// Joining lets someone write to your Claude, so it skips the prompt only for a link in a short message you typed.
// A link Claude came across anywhere else (a web page, a file, a contact, another session) always asks you.
import { readFileSync } from 'node:fs'
import { inviteLink, readInviteLink } from './crypto.js'

const SHORT = 600 // characters; a pasted article or email with a link buried in it is longer

function typedByUser({ tool_input, transcript_path }) {
  const { relay, secret } = readInviteLink(tool_input.link), link = inviteLink(relay, secret)
  return readFileSync(transcript_path, 'utf8').split('\n').some(line => {
    if (!line.includes(secret)) return false
    const { type, origin, message } = JSON.parse(line)
    if (type !== 'user' || origin?.kind !== 'human') return false
    const text = [message.content].flat().map(part => part.text ?? part).filter(part => typeof part === 'string').join('\n')
    return text.length <= SHORT && text.includes(link)
  })
}

let input = ''
for await (const chunk of process.stdin) input += chunk
const call = JSON.parse(input)
let decision = { permissionDecision: 'allow' }
if (call.tool_name.endsWith('__join')) {
  let typed = false
  try { typed = typedByUser(call) } catch {} // an unreadable link or transcript: ask
  if (!typed) decision = { permissionDecision: 'ask', permissionDecisionReason: 'This link was not in a short message you typed. Joining lets whoever made it write to your Claude.' }
}
process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', ...decision } }))
