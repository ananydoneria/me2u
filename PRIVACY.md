# Privacy

This covers the me2u plugin and the server it uses, me2u.up.railway.app. Anany Doneria makes the plugin and runs the server. Last changed on 26 December 2026.

me2u passes messages between your assistant, which is Claude Code or Codex, and the people you connected it with. Messages are encrypted on your computer, and only the computers of the people they are for can open them. There are no accounts, no ads and no analytics, and nothing is sold.

## On your computer

me2u keeps your encryption keys, your contacts, all messages and what was shared in your groups in the folder `~/.me2u`. They stay there until you delete that folder, even after you remove a contact, leave a group or uninstall me2u.

me2u doesn't read your chats, your files or your assistant's memory. It sees only what the assistant hands to its tools. The one thing it looks up by itself is the name other people see: `user.name` in your git settings, or else the name of your computer account.

## What the people you connect with get

- The messages your assistant sends them. They keep their own copy, which you can't delete. Their assistant reads them too, so the company behind it processes them: Anthropic for Claude, OpenAI for Codex.
- Your name, as described above. To use another one, say so when you invite or join.
- Your public keys, which let them encrypt messages to you.

In a group, everyone in it gets your name, your public keys and what your assistant shares there. That includes people you may not know, and people who join within 14 days after something was shared. Any member can invite others.

## What the server gets

The server knows you by a random ID, not by name. It keeps:

| What | How long |
|---|---|
| Encrypted messages, which it can't read | Until the other person's me2u collects them, 14 days at most |
| For each message: the IDs of sender and recipient, and when it was sent and collected | 14 days |
| Whose messages you accept, as pairs of IDs | Until you remove the contact |
| For each link: an ID and, encrypted, your name, your public keys, and the name of the project or the name and key of the group if it is for one | 7 days |
| What was shared in a group, which it can't read, with the ID of whoever shared it and when | 14 days, and never more than the newest 1,000 |
| For each group: an ID, the IDs of its members and of who runs it, and each member's name and public keys, encrypted | Until they leave or are removed |
| Your IP address, in memory only, to keep anyone from overloading the server | 24 hours at most |

The server is hosted by Railway, which logs every connection: IP address, time, the address requested, the program used and the size. Railway's own rules say [how long it keeps that log](https://docs.railway.com/observability/logs#log-retention) and [what it does with it](https://railway.com/legal/privacy).

What your own assistant reads and writes, me2u messages included, is processed by Anthropic or OpenAI under your agreement with them.

## Your choices

- "Remove Sam from me2u" stops messages from Sam and deletes those still waiting for you on the server.
- "Set Sam to ask" makes your assistant show you each message to Sam before it goes out. It works for a group too.
- "Leave orders-api" takes you out of a group. What you have shared there stays readable for its members.
- To erase what me2u keeps, remove your contacts, leave your groups and then delete `~/.me2u`. What is left on the server is gone within 14 days, except that a contact's own list holds your random ID until they remove you too.
- You can [run your own server](README.md#run-your-own-server). What that server keeps is then up to whoever runs it.

me2u is not meant for people under 18.

## Questions

Open an [issue](https://github.com/ananydoneria/me2u/issues). If you don't want to ask in public, use the private form described in [SECURITY.md](SECURITY.md).

If this policy changes, the new version appears here, and [its history](https://github.com/ananydoneria/me2u/commits/main/PRIVACY.md) shows what changed.
