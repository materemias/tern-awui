# Phone calls from the agent

An omp agent can ring your Android phone like a real call. You pick up on the lock screen, say hello, and talk to the session through omp's live voice mode. It is meant for the rare case where an agent needs you now: production is down, live money is at risk, data is about to be lost, or you told it to call you when something happens. You write that rule yourself, and the server decides how often a call may come, not the model.

## What you get

- **A real incoming call.** The **tern-awui+** app shows a full-screen call with the session's title and the agent's reason, and rings with your ringtone. It follows the phone's silent and vibrate modes.
- **Answer without unlocking.** Over the lock screen only the call shows: the voice's lines, mute, speaker, a black screen for the pocket and hang up. **Open session** asks for your fingerprint or PIN and opens the whole session, the call still running.
- **A voice that knows why it called.** You say hello, and it says why. It knows what the session has worked on lately and hands coding work to the session as ordinary turns.
- **Mute** silences the ring while you get somewhere you can talk, and **I'm at my desk** stops it and brings the session to the front in Tern.
- **Between calls** the app shows the tern-awui web app, so it can replace the home screen shortcut.

Three pieces make this work: the `call_user` tool, which the tern-awui omp extension offers while a phone is registered; the tern-awui server, which checks your limits and rings the phone through Firebase Cloud Messaging (FCM); and the tern-awui+ app on the phone.

## What you need

- tern-awui installed and working on the phone over Tailscale (see the [README](../README.md#install)).
- An omp with live voice mode: newer than 18.13.3, signed in to OpenAI Codex. omp sessions started before you updated tern-awui need `/restart` once.
- An Android phone with Android 10 or newer. There is [no iPhone app yet](#no-iphone-app-yet).
- A Google account for your own free Firebase project, with the [Firebase CLI](https://firebase.google.com/docs/cli) and the [gcloud CLI](https://cloud.google.com/sdk/docs/install), or just a browser for the Firebase console.

Setup takes five steps.

## 1. Create your own Firebase project

Every install uses its own Firebase project. The server sends rings with a key that reaches every phone registered in that project, so don't share a project between people.

With both CLIs signed in to the same Google account:

```bash
P=tern-awui-$(whoami)          # any free project id
D=~/.config/tern-awui          # or $TERN_AWUI_CONFIG, if you set one
umask 077

firebase projects:create "$P" --display-name tern-awui
APP=$(firebase apps:create ANDROID "tern-awui+" --package-name io.github.materemias.ternawui --project "$P" \
  | sed -n 's/.*App ID: //p')
firebase apps:sdkconfig ANDROID "$APP" --project "$P" > "$D/google-services.json"

gcloud services enable fcm.googleapis.com --project "$P"
gcloud iam service-accounts create tern-awui-fcm --display-name "tern-awui FCM sender" --project "$P"
gcloud projects add-iam-policy-binding "$P" --condition=None \
  --member "serviceAccount:tern-awui-fcm@$P.iam.gserviceaccount.com" --role roles/firebasecloudmessaging.admin
gcloud iam service-accounts keys create "$D/firebase-service-account.json" \
  --iam-account "tern-awui-fcm@$P.iam.gserviceaccount.com" --project "$P"
```

That service account can only send messages, so a leaked key can't touch anything else in the project. Google may take a minute or two to apply the new role, and until then sends fail with `PERMISSION_DENIED`.

To use the [Firebase console](https://console.firebase.google.com/) instead, create a project, add an Android app with the package name `io.github.materemias.ternawui`, and download its `google-services.json`. Then get a key under Project settings, Service accounts, Generate new private key. That key has admin rights over the whole project: it works, but it grants more than the CLI route. Save both files in `~/.config/tern-awui/` as `google-services.json` and `firebase-service-account.json`, and `chmod 600` them.

Both files stay on the desktop. The app holds no Firebase settings of its own and asks your server for them when you connect it, so the same APK works with anyone's project. Keep the files out of git; the repo's `.gitignore` already skips both names.

## 2. Install the app

On the phone, download the newest `tern-awui-plus-<version>.apk`, linked from the [README](../README.md#omp-can-call-you), and open it. A release carries a new APK only when the app changed, so the newest APK can be older than the newest release. Android asks once to allow installs from your browser or file manager. The app shows up as **tern-awui+**, with the ink tern head as its icon.

To build it yourself, you need JDK 21 and the Android SDK (platform 36):

```bash
cd android && ./gradlew assembleRelease
# android/app/build/outputs/apk/release/app-release.apk, signed with your debug key
```

A self-built APK and the release APK carry different signatures. Android won't update one with the other, so uninstall the app before you switch.

## 3. Connect the phone

1. Turn on Tailscale on the phone and check that the tern-awui address opens in its browser.
2. Open **tern-awui+**, enter that address (for example `https://my-desktop.tailnet-name.ts.net:4380/`) and tap **Connect**.
3. Allow what it asks for: the microphone, nearby devices (for Bluetooth headsets), notifications, and running in the background. On Android 14 and newer it may also ask for full-screen notifications; without that permission a call can't light up the lock screen.
4. On OnePlus, Xiaomi, Samsung and similar phones, also allow autostart and remove battery limits for the app in the phone's settings. Otherwise the phone may not ring once the app was swiped away.

The app registers the phone with your server and then shows the tern-awui web app. On the desktop, the server writes `~/.config/tern-awui/call.json` with the default rules, and every running omp on the current extension gets `call_user` within seconds, without a restart.

## 4. Set your rules

`~/.config/tern-awui/call.json`:

```json
{
  "when": "Call only when I explicitly asked you to call me in this situation, or when you find an emergency that needs my answer right now: a critical incident in a system (production down, data loss, live money at risk), an active attack or security breach, or another matter of the highest priority that can't wait until I'm back at my desk. Unless I asked for it, never call for routine questions, progress updates or finished work.",
  "ringSeconds": 45,
  "minMinutesBetween": 10,
  "maxPerDay": 8
}
```

- `when` is your own wording of when the agent may call, and it goes word for word into the tool's description. The default allows two cases: you asked for a call, in the prompt or the session's instructions ("if the deploy fails, call me"), or the agent found an emergency that can't wait. Without a `when`, the agent gets the default. omp reads it when a session starts, so run `/restart` in running sessions after you change it.
- `ringSeconds` is how long the phone rings, 10 to 180.
- `minMinutesBetween` is the shortest gap between two calls, 0 to 1440.
- `maxPerDay` caps the calls in any 24 hours, 1 to 50.

The server applies the three limits, not the model, and rings only one call at a time. Values out of range are clamped, and a missing key takes its default. A call your limits stop doesn't get lost: it comes as a missed call you can call back (see [Missed calls](#missed-calls)).

## 5. Try it

Lower `minMinutesBetween` first if you plan several tries. Ask an omp session something like "This is a test, not a real incident: call me with call_user and say it's a test call." Then lock the phone.

When it rings, tap **Answer**. You don't need to unlock. A short beep tells you it's listening: say hello, and the voice says why it called. If the call doesn't connect within 30 seconds, or once it has ended, **Close** puts the phone back on the lock screen.

The ringing call has two more buttons:

- **Mute** silences the ringtone and vibration. The call stays on screen, silently, until you answer, decline or it times out. The volume keys do the same, as on a normal call.
- **I'm at my desk** is for when you're at the computer anyway. The phone stops ringing, Tern brings the calling session to the front, and the agent learns that you're there. It doesn't call again and ends its turn with a written summary of what it needs from you.

After you answer, the agent ends its turn with a written summary, and what you say on the call starts new turns.

## When you don't answer

The agent's `call_user` tool returns one outcome:

| Outcome | What happened | Counts against your limits |
|---|---|---|
| `answered` | You picked up. | yes |
| `at_desk` | You tapped **I'm at my desk**. | yes |
| `declined` | You tapped **Decline**. | yes |
| `missed` | Nobody answered within `ringSeconds`. | yes |
| `refused` | Your rules stopped it before it rang: another call was ringing, the gap or the daily cap, no phone or Firebase file, or an omp that can't take voice calls. The agent hears the reason. | no |
| `failed` | No phone could be reached (FCM refused the send), or omp lost the tern-awui server. | only if a phone already rang |
| `cancelled` | The agent's turn was stopped while the phone rang. | yes |

After `declined`, `missed`, `refused`, `failed` or `cancelled`, the agent is told not to retry right away. It goes on with what it can do and leaves a written summary for you to find. After `at_desk` it doesn't call again. A refusal by your limits tells the agent when the next call could ring.

Every call an agent asks for, refused ones too, gets a line in `~/.config/tern-awui/call-log.jsonl`: when it was asked and settled, the session's title and folder, the reason, the outcome and its detail. To read it: `jq . ~/.config/tern-awui/call-log.jsonl`.

## Missed calls

A call that didn't reach you becomes a missed call: one your limits stopped, one nobody answered, one you declined, and one no phone took. The agent hears that you can call back.

- **On the phone** a notification shows the session's name and the agent's whole message when you expand it, with **Call back** and **Dismiss**. A declined call gets no notification, since you just saw it. Without the tern-awui+ app, the web app's push notification tells you instead.
- **In the app** missed calls show on top of the session list, with the same two buttons. Tap the message to read all of it.
- **Call back** opens the session and starts its voice call, as if the phone had rung and you answered. The voice knows why it called and that you are calling back later, so it first checks whether the matter still stands. A callback doesn't count against your limits.
- **Dismiss** takes the call off the list and off every phone's notifications.

Missed calls stay for 24 hours. Once the session that called has closed, you can only dismiss them.

## Troubleshooting

- **omp doesn't offer `call_user`.** omp offers it only while the server has a registered phone and both Firebase files load; edits to the files take effect at once. Check that `~/.config/tern-awui/call-devices.json` lists your phone, and run `/restart` in sessions started before you updated tern-awui.
- **The call was refused because omp can't run voice calls.** Update omp: answering a call needs its live voice mode.
- **The call failed: "no phone could be reached".** FCM refused the send. The service log has the reason (`journalctl --user -u tern-awui` on Linux). Right after setup this is usually the new role still propagating.
- **Nothing rings, although the agent says it called.** The phone's battery settings are holding the app back (see step 3), or Tailscale was off. The app rings only after it reaches your server, so without Tailscale it stays silent, since you couldn't answer anyway.
- **The phone forgot the server.** Long-press the app icon and choose **Server**, or tap **Change server** on the app's error screen.
- **An uninstalled phone still counts.** The server checks each registered phone with FCM when it starts and every 6 hours, and drops phones whose app was uninstalled.

## Privacy

FCM carries only a call id, the session's pane number and the ring times. The reason and the session title travel from your server to the phone over Tailscale. The voice call goes between the phone and OpenAI, as with the microphone button in tern-awui.

## No iPhone app yet

tern-awui+ is Android only, and contributions are welcome. An iPhone app would involve:

- **An iOS app with CallKit**, which shows the system's incoming call screen, also on the lock screen, and **PushKit**, whose VoIP pushes wake the app for a call. iOS requires every VoIP push to report a call to CallKit at once.
- **The server sending through APNs** beside FCM. FCM can't deliver VoIP pushes, so the server would sign APNs requests with the developer account's key and send the same small ring message (`lib/fcm.ts` is the FCM sender, `call-devices.json` the phone registry). The app would use the same server API as the Android app: `GET /api/call/<id>` for the reason, then `answer`, `decline` or `desk` (see [how it works](architecture.md#phone-calls)).
- **The voice call in a WKWebView.** The call is WebRTC in the tern-awui page. A WKWebView can open the microphone from iOS 14.3 on, but nobody has tested whether its audio keeps working under CallKit's audio session, with the screen locked or in the background. Safari itself cuts the call when the page goes to the background.

## For maintainers: the release key

Releases attach an APK signed with the project's release key. The release workflow reads it from two repository secrets: `ANDROID_KEYSTORE_BASE64` (the keystore file, base64) and `ANDROID_KEYSTORE_PASSWORD`. The key alias is `tern-awui`. To create them once:

```bash
K=~/.local/share/tern-awui/release.p12   # outside the repo; never commit it
mkdir -p "$(dirname "$K")" && umask 077
keytool -genkeypair -keystore "$K" -storetype PKCS12 -alias tern-awui \
  -keyalg RSA -keysize 4096 -validity 10000 -dname "CN=tern-awui"
base64 -w0 "$K" | gh secret set ANDROID_KEYSTORE_BASE64 -R materemias/tern-awui
gh secret set ANDROID_KEYSTORE_PASSWORD -R materemias/tern-awui   # the password keytool asked for
```

Keep the keystore and its password backed up outside the repo. Updates must be signed with the same key, so if the key is lost, every user has to uninstall and reinstall the app. A local build signs with it when `TERN_AWUI_KEYSTORE` (the path) and `TERN_AWUI_KEYSTORE_PASSWORD` are set.
