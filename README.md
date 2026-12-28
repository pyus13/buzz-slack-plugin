<p align="center">
  <img src="icon.png" width="88" alt="Slack for Buzz icon">
</p>

<h1 align="center">Slack for Buzz</h1>

<p align="center">
  A private 1:1 Slack companion inside Buzz. Stay on top of asks, browse channels and DMs, run private agent research, and send reviewed replies without leaving your active Buzz chat.
</p>

<p align="center">
  <img src="banner.jpg" width="100%" alt="Slack Plugin for Buzz. Answer Slack messages without switching apps. A blue thread mascot sits above the title. The full desktop window shows an inbox, Jordan's question and private research. Piyush's reply floats in front, confirming signups rose 17.8% from 4,090 to 4,820. A green check marks the reply as sent. Features include private research, automatic drafts and five seconds to undo.">
</p>

## Install in Buzz

1. Open **Buzz → Settings → Plugins → Manage plugins → Add → Git or GitHub repository**.
2. Enter:
   - **Repository:** `pyus13/buzz-slack-plugin`
   - **Folder:** *(leave blank)*
3. Review the requested access (Slack API, Slack files, macOS Keychain, and opening links) and click **Install**.

## Screenshots

**Needs you** keeps the thread, research, and draft together. All photo club data is fictional.

<p align="center">
  <a href="docs/screenshots/inbox.png"><picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/inbox-dark.png">
    <img src="docs/screenshots/inbox.png" alt="Needs you shows the inbox, a Slack thread about a photo walk, and a private draft based on the signup sheet.">
  </picture></a>
</p>

<details>
<summary>More screenshots (4)</summary>

**Private research and review** · Check the figures and destination before sending.

<p align="center">
  <a href="docs/screenshots/private.png"><picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/private-dark.png">
    <img src="docs/screenshots/private.png" width="380" alt="The pinned Slack question stays above the private findings and suggested reply in the side panel.">
  </picture></a>
  <a href="docs/screenshots/review.png"><picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/review-dark.png">
    <img src="docs/screenshots/review.png" width="380" alt="Review shows the destination thread and confirms that the 10 open spots match the findings.">
  </picture></a>
</p>

**Channels and DMs** · Browse conversations, open a thread, or react to a pinned message.

<p align="center">
  <a href="docs/screenshots/channels.png"><picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/channels-dark.png">
    <img src="docs/screenshots/channels.png" alt="The channel browser shows direct messages, the walks channel, a pinned announcement, reactions, and the formatting toolbar.">
  </picture></a>
</p>

**Daily Briefing** · Catch up on followed channels and jump straight to the original messages.

<p align="center">
  <a href="docs/screenshots/briefing.png"><picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/briefing-dark.png">
    <img src="docs/screenshots/briefing.png" alt="Briefing groups unread updates from the gallery and walks channels with links to each conversation.">
  </picture></a>
</p>

</details>

## Features

- **Clean sidebar, two layouts:** adds only **Needs you** and **Briefing** to Buzz's sidebar. Opens beside your active Buzz chat (pinning the latest message when Private is open), or click **Expand** for a full resizable 3-pane view (Inbox, Slack, Private).
- **Private research & drafting:** ask a Buzz agent questions or draft replies in one collapsed private DM thread, with cited findings, stale-suggestion guards, and **Undo replace**. Defaults to your starred **Buzz Bestie** and can be overridden in settings.
- **Channels & DMs inside Slack:** collapsible sections, resizable sidebar, channel rules (**Follow**, **Asks only**, or **Mute**), new DMs, thread view, private research and drafting in channels, and workspace-wide search.
- **Formatting & full Slack actions:** formatting toolbar (bold, italic, strikethrough, code, lists, links, emoji, `@mentions`, live preview), two-way standard and custom reactions, live Socket Mode updates, inline private images/files, edit/delete your own messages, pin/unpin, mark read, and *Also send to #channel*.
- **Daily Briefing:** unread-only summaries for followed channels with clickable source bullets and opt-in consent.
- **Safe & fast:** tokens live in **macOS Login Keychain** (or memory only, never `localStorage`). Explicit consent before any chat text reaches an agent, prompt-injection framing, double `⌘↵` review-then-send with 5-second Undo, duplicate-send protection, auto-clearing when you reply in Slack, session/workspace fencing, round-robin sync, and windowed rendering for 1,500+ asks.

## Develop

```sh
node build.mjs                         # outputs plugin.js and manifest.json at the root
node build.mjs ~/buzz-plugins/slack    # builds directly into a local Buzz plugins folder
node --test test/*.test.mjs            # runs the unit test suite
```

## License

[MIT](LICENSE).
