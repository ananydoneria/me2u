// me2u in Claude Code, which starts one of these for each chat. Waking a chat is the job of the hooks: see wait.js.
import { serve, store } from './server.js'
import { currentSession } from './store.js'

const session = currentSession()
serve({
  name: 'Claude', pid: session.pid, chat: () => store.chatIn(session), wakes: () => !session.headless, tells: true,
  listening: ', for as long as this chat is open. If the computer sleeps, that happens about half a minute after it wakes up.',
})
