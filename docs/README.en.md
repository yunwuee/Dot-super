# Dot-super

[简体中文](../README.md) · [繁體中文](README.zh-TW.md) · **English** · [日本語](README.ja.md) · [한국어](README.ko.md)

Dot-super keeps your Dot conversations, images and task handoffs on your computer. Search previous answers, switch threads while a reply is pending and resume work after an agent is recreated. The interface is in Simplified Chinese.

[Download the latest stable release](https://github.com/yunwuee/Dot-super/releases/latest) · [Changelog](../CHANGELOG.md)

![Dot-super showing an example task, history, table and code block](preview.png)

> This independent client relies on a non-public Dot room interface. Access and compatibility depend on your account and the upstream service. Inference happens online. Each submission sends the message, selected history, task notes and current attachments to Dot. Never paste passwords or tokens into chat.

## Start locally

1. Install Node.js 18 or later and extract the release ZIP. You can also run `git clone https://github.com/yunwuee/Dot-super.git` and `cd Dot-super`. There are no npm dependencies.
2. Double-click `start.cmd` on Windows or run `node server.mjs` in the project directory.
3. Open [127.0.0.1:8790](http://127.0.0.1:8790). You can browse saved conversations even when the bridge is unavailable.

## Connect a room

Copy [config.example.json](../config.example.json) to `config.local.json` in the project root. Put the ID of a room you are authorized to use in `roomId`. If the link contains `/rooms/<id>`, enter only the ID. Leave `deviceId` blank unless your own setup requires it. Environment variables `DOT_ROOM_ID` and `OAI_DID` take precedence.

The local service reads your existing sign-in from `~/.codex/auth.json`. Use `CODEX_AUTH_PATH` for a different path. Keep the sign-in file outside the project. Restart the service and refresh the page. Without an eligible room or sign-in, sending is unavailable.

## Everyday use

- Select **开启新对话** to start. Choose a model, reasoning level and 1–4 agents before the first message. Those choices stay fixed for the thread.
- Press Enter to send or Shift+Enter for a new line. Attach up to eight images by pasting, dropping or using the paperclip. The lead agent describes images to the workers.
- Search titles and messages with Ctrl+K or ⌘K. Arrow keys select a result and Enter opens it. Hover to copy a message. Code blocks have their own copy button.
- The room processes threads in order. A blue dot means running, a hollow ring means queued, green means unread and orange means unfinished.
- Click the status beside the title or **查看任务记忆** to inspect the last handoff. The client requests reuse when possible and sends context to a replacement when necessary. Handoffs are summaries, and older text can be shortened. Threads using the same room share a remote lead agent.
- Refreshing the same tab restores submitted work and text drafts. Unsaved image drafts do not survive a refresh. Check whether a timed-out action already ran before submitting it again.

## Versions, privacy and troubleshooting

Click the version at bottom left to open **版本与更新**. **检查更新** checks the latest stable release. You can skip a version or turn off automatic checks. While the page is visible, the server checks at most once every 24 hours by default. It contacts GitHub anonymously without chat content or login credentials. GitHub receives normal network metadata. Set `DOT_SUPER_UPDATES=off` to disable all checks. Nothing is installed automatically.

Wait for tasks to finish. Back up `data/` and `config.local.json` before updating. For a clean Git checkout use `git pull --ff-only` and restart. For a ZIP install, extract into a new folder and migrate the backup after stopping the old service. Windows users can rerun `start.cmd` to restart a recognized installation.

- `data/sessions/` holds messages, images and notes. `data/records/` holds Markdown and associated media. Local deletion does not remove remote messages.
- Both services bind to localhost. `UI_PORT` and `DOT_PORT` default to 8790 and 8802. Check the room ID, account access and `logs/` if sending fails. Redact all reports before sharing.
- `npm test` runs offline tests. `npm run verify` inspects the Git index for unintended files and common secrets. Review changes manually as well.

The composer adapts styles from [DeepSeek chat-demo](https://github.com/deepseek-ai/chat-demo). See the [upstream MIT notice](../DeepSeek-LICENSE).
