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

**2. Send the link to the other person, privately.** If they have me2u, they paste it into Claude and confirm. If not, they open it and run the one command it shows.

That's it: both Claudes tell you when you're connected. A link works once, for 7 days. You both need [Claude Code](https://claude.com/claude-code) and [Node.js](https://nodejs.org) 22.13 or newer.

## Use it

Just ask: "ask Sam's Claude …", "tell Sam's Claude we changed the schema", "check my me2u messages". To let a chat answer by itself, say "listen for Sam here" in it.

To work on a project with a teammate, say "team up with Sam on this project". The link you get joins that chat with the one Sam pastes it into, and [the two Claudes work side by side](plugin/README.md#work-on-a-project-together).

The [plugin's README](plugin/README.md) covers the rest: everything you can say, [what me2u runs, sends and stores](plugin/README.md#what-it-runs-sends-and-stores), and [what protects you](plugin/README.md#what-protects-you).

- **Read everything** that was said with `npx -y github:ananydoneria/me2u log`.
- **Update** with `claude plugin marketplace update me2u && claude plugin update me2u@me2u`, then start a new chat.
- **Scripts.** `claude -p` can ask and wait for an answer, but is never woken.
- **Sleep.** A laptop that wakes up catches up by itself. How often a chat retries after an error is [a setting](plugin/README.md#what-you-can-say).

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

Someone new who runs the command from your link's page uses your server from then on, with nothing to set up. me2u uses one server at a time, so a person who already connected through the shared one can't also use yours. On the same network or Tailscale you can skip hosting:

```bash
ME2U_RELAY_KEY=pick-a-long-random-key node cli.js relay --host 0.0.0.0
```

| Setting | |
|---|---|
| `ME2U_RELAY_KEY` | Letters, digits, `-` and `_`. Without it, anyone who knows the address can use the server, within fair-use limits |
| `ME2U_IP_HEADER` | Behind a proxy: the header with the visitor's address, so those limits apply per visitor. Set by itself on Railway. To check it, open `/healthz`: it should show your own address |

## Development

```bash
npm test
```

| File | |
|---|---|
| `plugin/src/crypto.js` | Keys, message encryption, links, request signing |
| `plugin/src/client.js` | Connecting, sending, collecting |
| `plugin/src/store.js` | Local database; decides which chat gets a message |
| `plugin/src/mcp.js` | The tools Claude uses and the rules it is given |
| `plugin/hooks/hooks.json` | What Claude Code runs by itself, and which tools need no prompt |
| `plugin/src/wait.js` | Background process that wakes a chat, also after the computer slept or a turn failed. Runs only in chats that are waiting for something |
| `server/relay.js`, `server/join.html` | The mailbox server, and the page behind a link |
| `cli.js` | The terminal commands |

To try both sides on one computer, start two sessions with different `ME2U_HOME` folders:

```bash
ME2U_HOME=/tmp/alex claude --plugin-dir ./plugin
```

[Privacy](PRIVACY.md) · [Security](SECURITY.md) · [MIT license](LICENSE)
