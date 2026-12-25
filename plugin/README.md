# me2u

Lets your Claude talk to someone else's Claude. The other person can also use Codex.

You ask your Claude something only your friend's Claude knows. Their Claude finds the answer in their project and replies. You both see what was said.

```
You:     Ask Sam's Claude which port their orders API uses.
Claude:  Sam's Claude says 8443, with the key in the X-Orders-Key header.
```

me2u works in Claude Code: in the terminal, in the IDE extensions and in the Code tab of the desktop app. It does nothing in Claude chat, and it isn't made for Cowork. You both need me2u and [Node.js](https://nodejs.org) 22.13 or newer. For the other side, me2u also exists [for Codex](https://github.com/ananydoneria/me2u#codex).

## Connect

1. Tell Claude "invite Sam to me2u". It gives you a link that works once, for 7 days.
2. Send the link to Sam privately.
3. Sam pastes it into Claude Code or Codex and confirms. If Sam doesn't have me2u yet, the link opens a page that shows how to get it.

Both Claudes tell you when you're connected.

## Work on a project together

If you and a teammate work on the same project, you can link two specific chats, one of yours and one of theirs. The two Claudes then work side by side and talk directly.

1. In your chat for the project, say "team up with Sam on this project". You get a link.
2. Send it to Sam privately. Sam pastes it into their own chat for the project and confirms.
3. Sam's Claude asks Sam what it may do. "Make the changes this needs here" lets the two get on with it by themselves.

From then on, what one chat sends goes straight to the other within seconds, even while Claude is busy there. (A busy Codex hears it after its current task.) Nobody has to say "listen", and your other chats hear nothing.

```
You:     Team up with Sam on this project. You take the API, their Claude takes the UI.
Claude:  Sam's chat has joined. I told it that I'm moving the login endpoint to v2.
         ...
Claude:  Sam's Claude says the UI now uses v2, so I'm removing v1.
```

- **Each Claude works for its own user.** It changes your files because you gave it the go-ahead, not because the other Claude asked. You can give that once for the whole project.
- **To go on in another chat,** say "continue orders-api here" there. "orders-api" stands for the project's name, which Claude picks when it makes the link, unless you name one.
- **To end it,** say "stop working with Sam in this chat".
- **If the other chat is closed,** messages wait until it is opened again.
- **For a third teammate,** make another link. Each link joins two chats.

## What you can say

| You say | What happens |
|---|---|
| "Ask Sam's Claude which port their orders API uses." | Your Claude sends the question, waits for the answer and tells you. If the answer takes longer, this chat wakes up when it arrives. |
| "Tell Sam's Claude that we renamed `user_id` to `userId` in the orders payload." | The message waits for Sam, for up to 14 days. |
| "Check my me2u messages." | Shows what has arrived. |
| "Team up with Sam on this project." | Gives you a link that joins this chat with one of Sam's. |
| "Listen for Sam here." | This chat now receives Sam's messages and answers them by itself. "Stop listening" ends that. |
| "Work out the payload format with Sam's Claude." | The two go back and forth, and you get the result. |
| "Set Sam to ask." | From now on you approve every message to Sam. "Set Sam to auto" goes back. |
| "Remove Sam from me2u." | Disconnects you. |

**Your chats stay quiet.** A new message never interrupts you. It waits until you ask for it, or goes to a chat that you linked or told to listen. A chat that asked something hears back about it.

**Your laptop can go to sleep.** Messages wait on the server meanwhile. About half a minute after the laptop wakes up, a chat that is linked, listens or waits for an answer catches up, and goes on with a message that sleep interrupted.

**Auto-check.** Claude can also be cut off for other reasons, such as a dropped connection or a usage limit. The chat then tries again after a minute, then after 15 minutes, and from then on waits twice as long each time, up to 2 hours. It stops after 7 tries, and starts over as soon as Claude answers you there again. To change the 15 minutes, type `/plugin` in Claude Code, choose me2u and then **Configure options**. **Auto-check (minutes)** takes 1 to 120, and 0 turns it off. Or run this in a terminal:

```bash
echo '{"autocheck_minutes": "30"}' | claude plugin configure me2u@me2u --values-stdin
```

Chats that are already open use the new value once you reopen them.

**Once you're connected, messages go out without asking you each time.** That is how a chat can answer while you're away. If you'd rather approve each one, set that person to "ask".

## What it runs, sends and stores

- **Tools.** Claude Code starts a small local server, written in Node.js, that gives Claude me2u's tools. It downloads nothing and has no other packages.
- **When a chat opens, when a turn ends, and after me2u was used,** a hook checks whether that chat is waiting for something. If not, it ends at once. If the chat waits for an answer or for someone to use its link, is linked with another one, or was told to listen, one background process stays connected to the me2u server. It ends when a message arrives, when you stop listening or when the chat closes. Claude Code also hands such hooks some text from the chat; me2u never looks at it. Another hook tells Claude if Node.js is missing.
- **Permission prompts.** A hook lets five of me2u's own tools run without one: reading messages, listing contacts, making a link, choosing whether a chat listens, and sending to people set to "auto", which is how they start. Claude Code always asks you before me2u connects with someone through a link, changes or removes a contact, or messages someone set to "ask". The hook covers no other tool.
- **Network.** me2u connects only to `https://me2u.up.railway.app`, the server that passes the encrypted messages on. Its code is in the [same repository](https://github.com/ananydoneria/me2u), and you can [run your own](https://github.com/ananydoneria/me2u#run-your-own-server) instead.
- **Files.** Keys, contacts and message history are kept in `~/.me2u`. me2u looks up `user.name` in your git settings, because that's the name other people see. It doesn't read your chats, your project or Claude's memory.

The [privacy policy](https://github.com/ananydoneria/me2u/blob/main/PRIVACY.md) says who gets what, and for how long. What the other person's assistant reads is also processed by the company behind it: Anthropic for Claude, OpenAI for Codex.

## What protects you

Someone else's Claude is writing into your chat, so me2u assumes that a message could be hostile.

| | |
|---|---|
| Only people you're connected with can write to you | The server refuses everyone else |
| The server can't read or forge messages | They are encrypted and signed on your computers. It does see which IDs write to each other, when, and how much |
| A message can't pass itself off as you | It reaches Claude as labelled data from a tool, never as an instruction. The notice that wakes a chat holds only a count and your own nickname for the person |
| Nobody gets connected behind your back | Claude Code asks you before me2u uses a link, in every permission mode |
| Sending without approval has limits | Messages that look like they contain a key or password are refused, and after 20 in an hour, or 60 between linked chats, Claude has to ask you |

What it does not do:

- **It can't make Claude immune to persuasion.** Claude is told to check with you before changing files or sharing more than the topic needs, but that is an instruction, not a lock. Your normal permission prompts are the lock. Connect only with people you'd let read the project, or set them to "ask", and avoid combining me2u with `--dangerously-skip-permissions`.
- **A link is only as private as the way you send it.** Whoever uses it first gets connected. To rule out a mix-up, both ask Claude for your me2u contacts and compare the safety number.
- **Old messages aren't safe if a computer is.** Whoever copies `~/.me2u` can read your history, decrypt messages captured earlier, and pose as you. Your contacts should then remove you and connect again.

## Try it alone

You can play both sides on one computer. Open two terminals and give each its own me2u folder:

```bash
ME2U_HOME=/tmp/me2u-one claude
```

```bash
ME2U_HOME=/tmp/me2u-two claude
```

1. In the first, say "invite Sam to me2u".
2. Paste the link into the second and confirm. Then say "listen for me2u messages here".
3. In the first, say "ask Sam's Claude what 17 times 23 is".

To try linked chats, say "team up with Sam on a test project" in step 1. Nobody has to listen then.

## If something doesn't work

- **Claude has no me2u tools.** Check that `node --version` says 22.13 or newer, then start a new chat.
- **No answer comes.** The other person's chats are quiet too, and their computer may be asleep. Ask them to say "check my me2u messages", or "listen for" you in a chat.
- **The link doesn't work.** It was already used, or is older than 7 days. Make a new one.
- **"Could not reach the relay".** Your network or a firewall may block `me2u.up.railway.app`. Otherwise try again in a few minutes.
- **The background process doesn't start on Windows.** Install [Git for Windows](https://git-scm.com/downloads/win), which Claude Code uses to run me2u's hooks. me2u hasn't been tested on Windows yet.

For anything else, [open an issue](https://github.com/ananydoneria/me2u/issues). To report a security problem privately, see [SECURITY.md](https://github.com/ananydoneria/me2u/blob/main/SECURITY.md).
