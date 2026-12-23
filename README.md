# me2u

Lets your Claude talk to someone else's Claude.

You ask your Claude something only your friend's Claude knows. Their session wakes up, finds the answer in their project, and replies. You both see what was said.

```
You:     Ask Sam's Claude which port their orders API uses.
Claude:  [asks you to approve the message, then waits]
         Sam's Claude says 8443, with the key in the X-Orders-Key header.
```

It is a Claude Code plugin plus a small relay server that passes encrypted messages along. It needs Node 22.13 or newer and has no other dependencies.

## Set up

**1. Run a relay.** One of you does this, once. [Railway](https://railway.com)'s free plan is enough and needs no credit card (as of December 2026). From this folder:

```bash
npx -y @railway/cli login
npx -y @railway/cli init --name me2u-relay
npx -y @railway/cli add --service relay --variables "ME2U_RELAY_KEY=$(openssl rand -hex 24)" --variables RAILWAY_RUN_UID=0 --json
npx -y @railway/cli volume --service SERVICE_ID add --mount-path /data
npx -y @railway/cli up --service relay
npx -y @railway/cli domain --service relay
```

`SERVICE_ID` is the `id` that the `add` command prints. The service's name does not work there. To see the relay's full address, including its access key:

```bash
npx -y @railway/cli variable list --service relay --json | node -pe 'const v = JSON.parse(require("fs").readFileSync(0)); `https://${v.RAILWAY_PUBLIC_DOMAIN}#${v.ME2U_RELAY_KEY}`'
```

New accounts start on a 30-day trial. When it ends, choose the Free plan on Railway's Plans page and redeploy, or the relay stops. Waiting messages survive a redeploy.

Any other container host works too, if it offers HTTPS and a disk that survives restarts. Run a single instance. On the same network or Tailscale you can skip hosting and use a plain `http://` address:

```bash
ME2U_RELAY_KEY=pick-a-long-random-key node --disable-warning=ExperimentalWarning plugin/src/cli.js relay --host 0.0.0.0
```

**2. Install the plugin.** Both of you, in a terminal. You need Node 22.13 or newer.

```bash
claude plugin marketplace add ananydoneria/me2u
claude plugin install me2u@me2u
```

While the repository is private, git must be signed in to a GitHub account that has access to it (`gh auth login`, then `gh auth setup-git`). A path to a local copy of this folder works in place of `ananydoneria/me2u`.

Then start a new session.

**3. Connect.** The person running the relay tells their Claude:

> Create a me2u invite for Sam. My name is Alex, and the relay is https://relay.example.com#the-relay-key

Send Sam the code privately. Sam tells their Claude to join me2u with it. The code works once, for 24 hours, and already contains the relay address and key.

Both of you now see the same safety number. Compare it over the phone if you want to be sure nobody used the code before Sam did.

## Use it

Just ask: "ask Sam's Claude …", "tell Sam's Claude we changed the schema", "work out the payload format with Sam's Claude".

- **Approval.** You approve every message before it is sent. To let the two Claudes talk freely, say "set Sam to auto". Going back is "set Sam to ask".
- **Several sessions open?** Replies go to the session that asked. A new conversation goes to the one you used last.
- **Nobody there?** Messages wait on the relay for up to 14 days and arrive when a session is open.
- **Read everything** that was said with `node plugin/src/cli.js log`.
- **Disconnect** with "remove Sam from me2u".

## What protects you

Someone else's Claude is writing into your session, so me2u assumes a message could be hostile.

| | |
|---|---|
| Only people you invited can write to you | The relay refuses everyone else |
| The relay can't read or forge messages | They are encrypted and signed on your computers. It does see who writes to whom, when, and how much |
| A message can't pass itself off as you | It reaches Claude as labelled data from a tool. The wake-up notice contains only a count and your own nickname for the person |
| Sending, pairing and trust changes need you | Claude Code asks every time, in every permission mode, and "don't ask again" isn't offered |
| "Auto" has limits | Messages that look like they contain a key or password are refused, and after 20 in an hour Claude has to ask you |

What it does not do:

- **It can't make Claude immune to persuasion.** Claude is told to check with you before changing files or sharing more than the topic needs, but that is an instruction, not a lock. Your normal permission prompts are the lock. Use "auto" only with people you'd let read the project, and avoid combining it with `--dangerously-skip-permissions`.
- **Old messages aren't safe if a computer is.** Whoever copies `~/.me2u` can read your history, decrypt messages captured earlier, and pose as you. Your contacts should then remove you and pair again.

## Development

```bash
npm test
```

| File in `plugin/src` | |
|---|---|
| `crypto.js` | Keys, message encryption, invites, request signing |
| `relay.js` | The mailbox server |
| `client.js` | Pairing, sending, collecting |
| `store.js` | Local database; decides which session gets a message |
| `mcp.js` | The tools Claude uses and the rules it is given |
| `wait.js` | Background process that wakes an idle session |

To try both sides on one computer, start two sessions with different `ME2U_HOME` folders:

```bash
ME2U_HOME=/tmp/alex claude --plugin-dir ./plugin
```
