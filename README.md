<p align="center">
  <img src="docs/tern-awui.png" alt="tern-awui keeps your agents moving: an ink-wash tern head on cream paper" width="320">
</p>

# tern-awui

Keep your omp sessions moving from your phone. tern-awui is a small, fast web app for the [omp](https://github.com/can1357/oh-my-pi) agents running in [Tern](https://stencil.so/tern) on your desktop: see which one needs you, answer or steer it, and put the phone away.

**[Try the demo](https://materemias.github.io/tern-awui/)**: the real app in your browser with sample sessions and every feature, from tool approvals to a scripted voice call. It needs no Tern or omp, and nothing leaves the browser.

## Why not Tern's mobile app?

Tern's own mobile app follows Tern's layout, tab by tab. tern-awui does one job: it shows which session needs you and lets you answer it. It is one script of about 260 KB that opens straight onto your sessions, groups them by project instead of by tab, and understands omp's extensions ([Works best with](#works-best-with)).

I built it for how I work. Tern stays open on the desktop, tern-awui sits next to it in a browser tab, and the same app is installed on my Android phone. When I step away, I still see which agent finished and which one waits on me, and I can reply.

![tern-awui on a phone: a session waiting on an ask is answered with one tap, the running turn is steered, a swipe moves to the next session and the session wheel picks another, a voice call asks that session a question and reads back its answer, the screen goes black with the microphone on and comes back, and the eye hides sessions older than a day](docs/phone.gif)

## Features

- **Every session at a glance.** Working, waiting on you or idle, grouped by git repository, newest activity first. A red row waits on you, and a long press shows omp's recap. Title icons load fast on mobile data: the app fetches only the icon glyphs it shows.
- **One answer per turn.** A session reads as a chat. Each prompt gets one line, such as `Worked 7m12s · 38 tools · 3 failed`, then the final reply; a tap shows the work behind it.
- **Reply and steer.** Send a prompt, steer the running turn, queue a follow-up or stop the agent, with photos and omp's `/command` and `@file` completions.
- **Questions and approvals in one tap.** Fill in `ask` forms, approve a tool call once, or deny it with a reason the agent reads.
- **Stretchtext.** With [omp-stretch](https://github.com/materemias/omp-stretch), replies open as their gist and a tap grows the detail, in sync with the Tern pane.
- **Talk to omp.** The microphone button starts omp's live voice mode, a short beep says when it listens, and the voice hands coding work to the session. A black screen keeps the microphone on in your pocket.
- **omp can call you.** An agent with an emergency rings your Android phone ([more below](#omp-can-call-you)).
- **Notifications.** A push when a session finishes or needs you, and an unread count on the app icon. While you use the desktop they wait: two minutes after your last key press or mouse move, the phone gets what is still news.
- **Waiting.** With [Sterna](https://github.com/materemias/sterna), the sessions you set aside in Tern, grouped by who holds the next step, with **Done** and **Snooze**.
- **And more.** Model, effort and role switching, the context gauge, rewind, `/btw` and the steers it sends, subagents, swiping between sessions, pinch and double-tap zoom on images, sharing from other Android apps, continuing after a usage limit resets, plain terminals, Tern notes and screenshots of Tern's browser blocks. A dot on **About** says when a newer tern-awui is out. [How it works](docs/architecture.md#features-in-detail) has every feature in detail.

<details>
<summary>Screenshots</summary>

| Phone: sessions | Phone: a session | Phone: a question |
|---|---|---|
| ![Session list on a phone](docs/phone-list.png) | ![An omp session on a phone](docs/phone-session.png) | ![An open ask on a phone](docs/phone-ask.png) |

![Desktop browser: session list and an open session](docs/desktop.png)

</details>

![What needs you, on a phone: a session's edit to a restricted folder waits on an approval, the card shows the change in words and Approve once lets the turn finish with its changed file, then the Waiting popup groups the sessions set aside in Tern by who holds the next step, an approved PR on you is marked seen, and a review past its deadline is snoozed for a day](docs/workflow.gif)

## omp can call you

An agent with an emergency, or one you asked to call, rings your Android phone like a real call and says which session and why. You answer on the lock screen without unlocking and talk to the session through omp's voice mode. **Mute** silences the ring until you can talk, and **I'm at my desk** stops it and brings the session to the front in Tern. You write when an agent may call, and the server enforces how often. A call that doesn't reach you, because you missed it or your limits held it back, waits as a missed call with the agent's whole message, and **Call back** starts the session's voice call when it suits you.

[![An agent calls a locked Android phone: the call screen shows the session and why it calls, Mute silences the ring, the call is answered over the lock screen, the voice explains and its transcript appears, then the call is hung up](docs/call.gif)](docs/call.mp4)

It takes the **tern-awui+** Android app, [tern-awui-plus-0.18.0.apk](https://github.com/materemias/tern-awui/releases/download/v0.18.0/tern-awui-plus-0.18.0.apk) (the newest; a release carries a new APK only when the app changed), and a free Firebase project of your own. [Phone calls from the agent](docs/phone-calls.md) walks through the setup in five steps. Between calls the app shows the web app and does everything the installed web app does, its session notifications and Share to included, so it can replace the home screen shortcut.

There is no iOS app yet, and contributions are welcome. The server rings Android phones through FCM; an iPhone app would need CallKit and PushKit, with the server sending through APNs. [The setup page](docs/phone-calls.md#no-iphone-app-yet) lists what that involves.

## Works with Tern

tern-awui runs no agents of its own. Every session it shows is an omp in a Tern pane on your desktop, so both screens work on the same session. A draft typed on one shows on the other, and answers, model changes and rewinds go to the omp in its pane.

![One omp task handed over: a prompt typed in a Tern pane, finished and sent from a desktop browser, an ask answered on the phone, the reply's stretches opened and deepened there and shown open in Tern, a reply started on the phone and sent from the Tern pane](docs/handover.gif)

- **+ omp** starts omp in a new Tern tab in any project folder.
- **Closed** reopens an omp, Claude Code or Codex session you typed into in a new Tern tab, and searches all of them.
- **Park** puts a session, file or note away in Tern, still running, and the **Parked** tab brings it back.
- **Hibernated sessions** stay in the list with their age and chat, and a message wakes them.
- **Show on desktop** brings the session's pane to the front in Tern, and **Close** closes it.
- **Tern sessions.** With more than one, chips under the header narrow the list to one.
- **Updates.** Tern shows a toast when a new release is out, and **tern-awui: Update** in its palette installs it.

## Works best with

These run on the desktop beside Tern and omp. tern-awui picks them up by itself; **About** in the dock shows which ones this desktop has.

- **[omp-stretch](https://github.com/materemias/omp-stretch).** omp's replies arrive as short gists, and a tap grows the detail. The phone opens and closes the same stretches in sync with the Tern pane, and its ✦ asks the model for more.

  ```sh
  omp plugin marketplace add materemias/omp-stretch
  omp plugin install omp-stretch@omp-stretch
  tern plugin link ~/.omp/plugins/node_modules/omp-stretch/tern-plugin
  ```

- **[Sterna](https://github.com/materemias/sterna)** (formerly CodexBar AgentView). Set a session aside in Tern with a sentence about what it waits for, and code watches the wait. The phone's **Waiting** strip counts what is back on you.

  ```sh
  git clone https://github.com/materemias/sterna
  cd sterna && tern plugin link tern
  ```

- **[tern-focus-widen](https://github.com/materemias/tern-focus-widen).** In a Tern tab with four or more columns, the agent you focus gets the room and the others step aside.

  ```sh
  tern plugin install github.com/materemias/tern-focus-widen
  ```

- **[omp-compact](https://github.com/arksdev/omp-compact).** Folds omp's tool log in the Tern pane to one line per action, as tern-awui does on the phone, so both read alike.

  ```sh
  omp plugin marketplace add arksdev/omp-compact
  omp plugin install omp-compact@arksdev
  ```

Restart omp after installing an omp plugin. Each project's README has the rest of its setup, such as omp-stretch's renderer settings and omp-compact's Extension Transcript Presenters switch.

## Requirements

- [Bun](https://bun.sh) 1.4 or newer
- Tern and omp, with `tern` and `omp` on `PATH`
- [Tailscale](https://tailscale.com), logged in, with MagicDNS and HTTPS certificates enabled. The installer needs it; without it, see [Without Tailscale](#without-tailscale).
- git (optional, for grouping by repository and showing branches)

I use it daily on Linux with Chrome on Android. macOS is tested. iPhone (Safari) and Windows should work but are untested, and reports are welcome.

## Install

### With a coding agent

Paste this prompt into an agent (omp, Claude Code, Codex, …) running on the desktop where Tern runs:

```text
Install tern-awui (https://github.com/materemias/tern-awui) on this machine.

1. Read its README, especially Requirements, Install and Security.
2. Check every requirement and tell me what is missing instead of working around it.
   The installer needs Tailscale logged in with MagicDNS and HTTPS certificates enabled.
3. Clone it to ~/code/tern-awui (ask me if I want a different place), then run `bun install`.
4. Run `bun install.ts --dry-run`, summarize what it will write and run, and wait for my OK.
5. Run `bun install.ts` and give me the address it prints.

Never use Tailscale Funnel, port forwarding or a public tunnel.
At the end, remind me to run /restart in omp sessions that were already running.
Then ask whether I also want omp-stretch, Sterna or omp-compact
(the "Works best with" section) and install the ones I pick, following their READMEs.
```

### By hand

```bash
git clone https://github.com/materemias/tern-awui.git
cd tern-awui
bun install
bun install.ts            # add --dry-run to see every step first
```

The installer builds the web app, links the omp extension and the Tern plugin, starts a user service (systemd, launchd or Task Scheduler), publishes it on your tailnet with `tailscale serve`, and prints the address, e.g. `https://my-desktop.tailnet-name.ts.net:4380/`.

Open that address on each device while signed in to Tailscale. To install it as an app, use Chrome's ⋮ → *Add to Home screen* on Android or Safari's Share → *Add to Home Screen* on iPhone. The installer lets in only your own Tailscale login, so there is nothing to pair.

omp loads extensions only when it starts, so run `/restart` in sessions that were already running. The app marks outdated sessions and offers a **Reload** button that does it for you.

For phone calls from the agent, follow [docs/phone-calls.md](docs/phone-calls.md) after this.

### Without Tailscale

```bash
bun install && bun run build
bun server.ts                    # http://127.0.0.1:4380/, TERN_AWUI_PORT changes the port
```

Link `omp-extension/tern-mobile.ts` into `~/.omp/agent/extensions/` yourself. Reaching the server from other devices is up to you, so read [Security](#security) first.

### Updating and removing

```bash
git pull --ff-only && bun install && bun install.ts   # rebuild, update and restart the service
bun install.ts --uninstall                            # remove the service, the extension and the tailnet entry
```

A re-run keeps the port, allowed logins and other `TERN_AWUI_*` settings of the current install; a flag or variable you pass replaces them.

Settings and tokens live in `~/.config/tern-awui` (`TERN_AWUI_CONFIG` moves them). An install from the tern-mobile days moves `~/.config/tern-mobile` there by itself and leaves a link at the old path; delete the link once every omp session has been restarted.

## Security

**tern-awui has no authentication.** Anyone who can send it a request controls your terminals: they can type commands, read your agents' conversations and open files.

It listens on `127.0.0.1` only. What you put in front of that port decides who reaches it:

- **Loopback only** (no proxy): only programs on this machine.
- **Tailscale Serve** (what the installer sets up): only devices on your tailnet. `TERN_AWUI_ALLOW` (set by the installer) narrows that to your own Tailscale login.
- **Another authenticating proxy** (e.g. Cloudflare Access, an SSH tunnel): it must refuse everyone but you. Add the name it serves under to `TERN_AWUI_HOSTS`.

**Never expose it publicly:** no port forwarding, no Tailscale Funnel, no tunnel without its own login. It also assumes a single-user machine, since every local account can reach `127.0.0.1`.

What it does protect against, and why, is in [how it works](docs/architecture.md#security).

## Limits

- It is not a terminal emulator. Full-screen programs like vim or htop are only usable through the screen view and the key bar.
- Chat, answers and status need the omp extension. omp sessions started before it was installed, or before it changed, show as plain terminals or get a **Reload** until they restart.
- The extension uses some omp internals, so a new omp version can turn single features off until the extension catches up. Answering `ask` forms needs omp 18.18.3 or newer.
- Voice calls need an omp newer than 18.13.3 signed in to OpenAI Codex. A call stays on the phone that started it and ends when you leave the session. With the screen off, Android mutes the microphone, so use the black screen instead.
- Calls from the agent need an Android phone and a Firebase project; there is no iPhone app.
- Parking files and notes needs Tern 1.0.2 or newer. On older Tern, parking at all needs the Tern plugin the installer links.
- The desktop's update toast and palette commands, and some Tern session features, need the Tern plugin. After a `git pull`, `tern plugin reload tern-awui` loads the new one.
- The server asks GitHub for the latest release twice a day; `TERN_AWUI_UPDATE_CHECK=off` stops it.
- Tern's browser blocks show as a screenshot that refreshes every 10 seconds, not a live page; pages in a second Tern window and canvas blocks (whiteboards and plugin panels) don't show at all.
- Waiting needs Sterna on the desktop.
- A web app already on the home screen can keep its old icon after an update; remove it and install it again to get the new one.
- Holding notifications while you are at the desktop works on macOS, Windows and Linux with GNOME or a Wayland desktop such as KDE Plasma; on other X11 desktops, older Wayland ones and Cinnamon every notification goes at once. `TERN_AWUI_NOTIFY=always` turns it off.

The details, per feature and omp version, are in [how it works](docs/architecture.md#limits).

## More

- [How it works](docs/architecture.md): every feature in detail, the extension's protocol, configuration, build and tests.
- [Phone calls from the agent](docs/phone-calls.md): the setup for calls to your phone.
- [CHANGELOG](CHANGELOG.md)
- [Sterna](https://github.com/materemias/sterna): the desktop-side counterpart, with usage and agent counts in Tern's status line.
- License: [MIT](LICENSE). The bundled Nerd Font symbols are SIL OFL 1.1 ([license](assets/LICENSE-nerd-fonts-symbols)).
