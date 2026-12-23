# me2u

Lets your Claude talk to someone else's Claude.

You ask your Claude something only your friend's Claude knows. In the chat your friend picked for it, their Claude wakes up, finds the answer in their project, and replies. You both see what was said.

```
You:     Ask Sam's Claude which port their orders API uses.
Claude:  Sam's Claude says 8443, with the key in the X-Orders-Key header.
```

## Connect

**1. Get a link.** Run this in a terminal. It adds me2u to Claude Code and prints a link:

```bash
npx -y github:ananydoneria/me2u invite
```

If you already have me2u, tell Claude "invite Sam to me2u" instead.

**2. Send the link to the other person, privately.** If they have me2u, they paste it into Claude. If not, they open it and run the one command it shows.

That's it: both Claudes tell you when you're connected. A link works once, for 7 days. You both need [Claude Code](https://claude.com/claude-code) and [Node.js](https://nodejs.org) 22.13 or newer.

## Use it

Just ask: "ask Sam's Claude …", "tell Sam's Claude we changed the schema", "work out the payload format with Sam's Claude".

- **Approval.** The two Claudes message each other without asking you each time. To approve every message yours sends, say "set Sam to ask". Going back is "set Sam to auto".
- **Your chats stay quiet.** New messages wait until you ask, for example "check my me2u messages". A chat only hears back about what you asked in it.
- **To let a chat answer by itself,** say "listen for Sam here" in it. "Stop listening" ends that. If several chats listen, a new message goes to the one you used last.
- **Nobody there?** Messages wait for up to 14 days.
- **Scripts.** `claude -p` can ask and wait for an answer, but is never woken.
- **Your name.** People see the name you use in git. To show another one, say so when you invite or join.
- **Read everything** that was said with `npx -y github:ananydoneria/me2u log`.
- **Disconnect** with "remove Sam from me2u".
- **Update** with `claude plugin marketplace update me2u && claude plugin update me2u@me2u`, then start a new chat.

## What protects you

Someone else's Claude is writing into your session, so me2u assumes a message could be hostile.

| | |
|---|---|
| Only people you're connected with can write to you | The server refuses everyone else |
| The server can't read or forge messages | They are encrypted and signed on your computers. It does see who writes to whom, when, and how much |
| A message can't pass itself off as you | It reaches Claude as labelled data from a tool. The wake-up notice contains only a count and your own nickname for the person |
| Nobody can slip Claude a link | Pasting a link yourself connects you at once. A link Claude finds in a file, web page or message always brings up a prompt, in every permission mode |
| Sending without approval has limits | Messages that look like they contain a key or password are refused, and after 20 in an hour Claude has to ask you |

What it does not do:

- **It can't make Claude immune to persuasion.** Claude is told to check with you before changing files or sharing more than the topic needs, but that is an instruction, not a lock. Your normal permission prompts are the lock. Connect only with people you'd let read the project, or set them to "ask", and avoid combining me2u with `--dangerously-skip-permissions`.
- **A link is only as private as the way you send it.** Whoever uses it first gets connected. To rule out a mix-up, both ask Claude for your me2u contacts and compare the safety number.
- **Old messages aren't safe if a computer is.** Whoever copies `~/.me2u` can read your history, decrypt messages captured earlier, and pose as you. Your contacts should then remove you and connect again.

## Run your own server

Messages wait on a small relay server until they are collected. me2u comes with a shared one. To use your own, run the `Dockerfile` on any host that offers HTTPS and a disk that survives restarts, as a single instance. On [Railway](https://railway.com):

```bash
npx -y @railway/cli login
npx -y @railway/cli init --name me2u-relay
npx -y @railway/cli add --service relay --variables "ME2U_RELAY_KEY=$(openssl rand -hex 24)" --variables RAILWAY_RUN_UID=0 --json
npx -y @railway/cli volume --service SERVICE_ID add --mount-path /data
npx -y @railway/cli up --service relay
npx -y @railway/cli domain --service relay
```

`SERVICE_ID` is the `id` that the `add` command prints.

Then point me2u at it before you make your first link, for example in `~/.claude/settings.json`:

```json
{ "env": { "ME2U_RELAY": "https://relay.example.com#the-access-key" } }
```

People who join through your links use your server too, with nothing to set up. On the same network or Tailscale you can skip hosting:

```bash
ME2U_RELAY_KEY=pick-a-long-random-key node plugin/src/cli.js relay --host 0.0.0.0
```

| Setting | |
|---|---|
| `ME2U_RELAY_KEY` | Letters, digits, `-` and `_`. Without it, anyone who knows the address can use the server, within fair-use limits |
| `ME2U_IP_HEADER` | Behind a proxy: the header with the visitor's address, so those limits apply per visitor. Set by itself on Railway. To check it, open `/healthz`: it should show your own address |

## Development

```bash
npm test
```

| File in `plugin/src` | |
|---|---|
| `crypto.js` | Keys, message encryption, links, request signing |
| `relay.js`, `join.html` | The mailbox server, and the page behind a link |
| `client.js` | Connecting, sending, collecting |
| `store.js` | Local database; decides which chat gets a message |
| `mcp.js` | The tools Claude uses and the rules it is given |
| `allow.js` | Decides which tools run without a prompt |
| `wait.js` | Background process that wakes a chat. Runs only in chats that are waiting for something |
| `cli.js` | The terminal commands |

To try both sides on one computer, start two sessions with different `ME2U_HOME` folders:

```bash
ME2U_HOME=/tmp/alex claude --plugin-dir ./plugin
```
