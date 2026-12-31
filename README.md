# Resolume Timeline

A timeline and cue sequencer for **Resolume Arena 7**, for live shows. It runs on the same Mac as
Resolume. You place clips on layers, draw automation for any Resolume parameter (opacity, effects,
transforms, groups, a single clip) and play it all against an internal clock or incoming **LTC timecode**.
Several timelines (songs) sit in one showfile and are stepped through with **GO**.

It controls Resolume over OSC (port 7000), plus the REST API and WebSocket (port 8080).
Automation reaches Resolume at about 60 values a second while playing, so fades and moves look as
smooth as they draw. A tablet on a USB cable (or on the network) follows and runs the show in a browser.

![Editor](docs/screenshots/editor.png)

*The screenshots show a demo showfile (five songs, three breaks) against a stand-in for Arena.*

## Get the app

There is no signed download: you build the app on your own Mac in one step. An app built on your
Mac opens without the Gatekeeper warning that a downloaded, unsigned app would get.

**You need** macOS 13 (Ventura) or newer and about 3 GB of free disk space, plus:

- the Xcode Command Line Tools (Swift compiler, codesign): `xcode-select --install`
- Node.js 22.12 or newer: the LTS installer from [nodejs.org](https://nodejs.org), or `brew install node`

The build script checks all of this and says what is missing.

**Build and install:**

1. Download the source: `git clone https://github.com/planet-6/resolume-timeline.git`, or on GitHub
   *Code › Download ZIP* and unzip it.
2. Double-click **`Build Resolume Timeline.command`** in that folder. A Terminal window shows the
   build (about 2 to 5 minutes, the first time longer: npm downloads the packages and Electron).
   - The first time macOS may refuse to open the file, because it came from the internet. Click
     *Done*, open System Settings › Privacy & Security, scroll down, click **Open Anyway** next to
     the file's name and confirm. (On macOS 14 and older, right-click › **Open** › Open also works.)
   - No warning at all: run it in Terminal from the folder instead: `bash scripts/build-app.sh`
3. The app is copied to `/Applications` (or `~/Applications` if `/Applications` is not writable).
   Start it from there, with Spotlight, or with `open -a "Resolume Timeline"`.

`scripts/build-app.sh --help` lists the options (another install folder, build only, replace
without asking).

**Microphone (LTC input):** the first time the app opens an audio input for LTC, macOS asks
*"Resolume Timeline" would like to access the microphone*. Click **Allow**. If you clicked Don't
Allow, or LTC stays silent: System Settings › Privacy & Security › Microphone, turn on
Resolume Timeline and restart the app. After an update macOS may ask again; if the switch is on but
LTC is still silent, reset it with `tccutil reset Microphone com.gregorkunc.resolume-timeline` and
restart the app.

**Update:** in the source folder run `git pull` (or download a new ZIP), then double-click
`Build Resolume Timeline.command` again. It asks before it replaces the installed app and moves the
old one to the Trash. Your showfiles and session are not touched.

## Views

### Editor (SETUP)

The timeline, edited like Ableton Live's Arrangement View.

- **App bar:** the showfile (name, save state, new / open / save / export), `VIEW`, the **Rig** pill
  (Arena, the selected deck, the tablet, the LTC inputs, Reconnect, Rig settings) and `SETUP | SHOW`.
- **Timeline cards:** one card per timeline or break, with its clock, start TC, length and BPM. The row
  scrolls sideways like browser tabs; the open card and NEXT stay in view. A card's menu edits,
  duplicates, inserts or deletes it. `+ Timeline / Break` adds one, `Setlist` (⌘L) shows the whole show as a list.
- **Transport:** the clock with bar and section, the LTC input, ⏮ ■ ▶, the time remaining, BPM with
  **LINK** to Arena's tempo, AUTO-KEY, REC ARENA and **Health**: one line that says *All OK* or what is
  wrong, with the details on a click.
- **Layers and clips:** mirror the Arena composition (layers in Arena's order, groups, decks).
  - Drag clips in from the Clips panel.
  - Trim, split, duplicate, copy and paste them; fade handles on the clip edges.
  - A clip follows the playhead: stop pauses it, scrubbing moves it. A background can run free instead.
    Start anywhere: the clip under the playhead goes on air at its right place.
  - Move a clip to another layer or deck in Arena, and **Health › Move cues…** moves its cues with the
    clip's own automation. Layer automation stays on its layer (Copy lane / Paste lane copies it to another).
- **Automation lanes:** one lane per Arena parameter. Curves include linear, hold, ease and Resolume's
  curve families, and a segment can be bent with Option-drag. With AUTO-KEY on, turning a parameter in Arena writes the keyframe at the playhead, and makes the lane if there is none.
  Drag a lane's name up or down to reorder the lanes of a layer.
- **Time selection:** select a span across rows, then cut, copy, paste, duplicate or delete the time.
  Snap to the bar grid or to timecode.
- **Markers:** right-click the marker strip. Name a marker or give it a song part (INTRO, VERSE, CHORUS,
  DROP…) and a colour; the markers are the song's sections everywhere in the app.
- **Tempo:** BPM, the bar grid and bar 1, and tempo changes on the **TEMPO** lane (steps or ramps). Arena follows.
- **Toolbar:** Automation mode (A), lanes All / Animated / None, TC | BARS, SNAP, LOCK (Live's Lock
  Envelopes), zoom (Z whole song, X back) and row heights Auto / Fixed.
- **Right panel:** *Clips* (the composition's clips by layer), *Automation* (every lane of the timeline)
  and *Inspector*: the selected layer, clip or group with all its parameters in Arena's order, ranges and
  units. Right-click a parameter to open its lane.
- **VIEW:** UI size (90 to 150 %, ⌘+ / ⌘- / ⌘0), layouts, keyboard shortcuts (`?`), the MIDI controller.

![Marker menu](docs/screenshots/markers.png)

### Automation

The line says who owns a parameter: a **clip** parameter (solid, orange label) moves with its clip, a
**layer** parameter (dashed) and a **group** parameter (dotted, violet) stay on the timeline. In
Automation mode (A) each layer draws one chosen lane over its clips, so the whole song reads at a glance.

![Automation mode](docs/screenshots/automation.png)

### SHOW mode: Desktop style

A control band (NOW / NEXT, bar and section, time to the end, ← BACK · ■ STOP · ▶ PLAY · **GO →**, and
**UNLINK** set apart), a health row, and a minimal picture of the show:
- the section strip;
- **LAYER · NOW:** what each layer plays and what moves now, or what it waits for;
- a **radar** of the next 32 bars with every clip and automation move;
- **COMING:** the next events with a countdown in bars and seconds, or the rundown.

Timeline edits are locked. Stop, switching timelines and leaving SHOW need a second press while it plays.

![Show view, desktop](docs/screenshots/show-desktop.png)

### SHOW mode: Tablet style

The same show view, readable from two metres, with big **BACK · STOP · PLAY · GO** buttons.
- A tablet or phone shows only this view; the editor stays on the computer.
- Tap **FULL SCREEN** to hide the browser. Android's Back leaves full screen, not the show.
- `VIEW` sets its size (Compact, Normal or Large) and holds the rarely used **REC ARENA** and **SETUP**.
- The screen stays on through the browser's wake lock (**Awake** in the top bar).

A **phone** gets a compact version of this view.

![Show view, tablet](docs/screenshots/show-tablet.png)

<img src="docs/screenshots/phone.png" alt="Show view, phone" width="300">

### Mini window

For one laptop without a tablet: a bar that floats over a full-screen Resolume, docked to an edge of the screen.
- It shows Now / Next, the bar and section with a progress bar for the section, the time to the end and the next events.
- On an LTC timeline it shows the incoming timecode: green when it drives the timeline, amber when it is another timeline's, red with no signal.
- Its buttons: ⏮ · STOP · PLAY · UNLINK · ← · GO →.
- It can be a strip (top or bottom edge) or a column (left or right edge); drag its edge to set the thickness.
- Turn it on with VIEW › Mini window, or with **View › Mini Window (⇧⌘M)**.

![Mini window, strip](docs/screenshots/mini-strip.png)

## Features

### Tablet over USB or the network

Rig › **Tablet** turns tablet access on. Each tablet link carries an access key.
- **USB cable** (steadiest: no network, no hotspot): an Android tablet with USB debugging links by
  itself (`adb reverse`, again after a replug). With **Open when plugged in** on, the tablet wakes its
  screen and opens the show view in Chrome, in the same tab each time. adb comes from Android platform
  tools (`brew install android-platform-tools`).
- **Wi-Fi / Ethernet:** a QR code and the link for a browser on the same network. Switch it off and the
  app listens only on this Mac: only a tablet on the cable reaches it.

The engine runs on the Mac: when a tablet drops out, Arena keeps playing and the tablet reconnects by itself.

### Show safety

- **UNLINK** (⌘. or a MIDI button): when timecode goes wrong, one press stops sending to Arena and
  ignores LTC; Arena's clips keep running. RELINK follows timecode again; it is
  available only while timecode comes in (PLAY goes on without it).
- **MIDI controller** (VIEW › MIDI controller): learn buttons for UNLINK, GO and Play / Stop.
- **Health** names what needs attention: no LTC, a timeline not running, clips on an empty slot,
  layers the timeline uses that Arena doesn't have, or another composition open in Arena (then nothing
  is sent). Empty timeline layers that Arena doesn't have are simply dropped.
- Nothing stops the engine's clock; a panel that fails, fails alone.

### Undo

⌘Z / ⇧⌘Z, or Edit › Undo / Redo in the app menu, undo and redo everything you edit:
- clips, keys, lanes and markers on a timeline;
- the rundown: a timeline or break added, deleted, moved or edited. A deleted timeline comes back with everything on it.

⌘Z takes back the latest change, whether it was on the timeline in front or in the rundown. In a text field it undoes the typing.

### Project settings (per showfile)

Rig settings hold what the whole show shares on this rig, and are saved in the showfile (`.rtshow`), so every project keeps its own:
- Arena's address and ports;
- the LTC inputs: an audio device and channel (any input of the interface) for SMPTE A and SMPTE B, each with a timecode **offset**;
- the audio track's output and channels;
- *Follow TC*;
- whether Arena goes back to the previous deck after a cue from another deck.

Each timeline's own settings are in its card's *Edit*: which timecode it follows (Internal, LTC A or LTC B), its start TC, FPS, freewheel and tempo.

### External timecode (LTC)

The main way to run a show: each song is a timeline that plays to incoming SMPTE / LTC, read from any
input channel of an audio interface.
- **Per timeline:** choose *LTC A* or *LTC B* and a start TC, e.g. `05:00:00:00` for song 05. That timeline owns the timecode from its start TC up to the next timeline's start TC on the same input.
- **GO before the timecode:** the timeline waits at 0. As soon as its timecode arrives, it plays from `incoming TC − start TC`.
- **GO while the timecode already runs:** the timeline joins at once, at the right place.
- **Follow TC on:** incoming timecode selects its timeline by itself, with no GO. If 05's timecode arrives while 04 is selected, 05 is selected and plays.
- **Follow TC off:** a timeline whose timecode isn't coming in stays stopped. The transport shows *not here*, and SHOW mode raises the alarm *TIMELINE NOT RUNNING*.
- **Offset (Rig settings):** added to all timecode on an input, like the SMPTE offset in Arena: `+5` runs the timelines five frames ahead when timecode comes late, `-09:00:00:00` brings a source that starts at 10:00 to 01:00. Start TCs stay as they are; the offset shows next to the LTC state.
- **An unplugged interface:** the timeline plays on by its own clock and Health says so; LTC takes over by itself when it is back.
- **Dropouts:** when the signal is lost, the timeline plays on by its own clock, without a jump, until its end. PLAY and STOP unlock; timecode that comes back takes over again.
- **PLAY and STOP** are locked while timecode runs the timeline. UNLINK lets go of it: PLAY then goes on without timecode, RELINK follows it again.

## Build

Requirements:
- macOS 13 or newer, Apple silicon (an Intel Mac should build too, untested)
- Node.js 22.12 or newer (`.nvmrc`: `nvm install` picks the tested version)
- Xcode Command Line Tools (`xcode-select --install`) for the Swift LTC helper
- Resolume Arena 7 on the same Mac
- For a tablet on USB: Android platform tools (`brew install android-platform-tools`)

```bash
npm install
npm run dist        # → dist/mac-arm64/Resolume Timeline.app (and a .dmg / .zip)
```

The app is signed ad hoc. On another Mac, open it the first time with right-click › Open.
`scripts/build-app.sh` (see [Get the app](#get-the-app)) builds only the `.app` for this Mac and installs it.

Development:

```bash
npm run dev         # the Electron app with hot reload
npm run web         # the same engine in the Vite dev server, UI at http://127.0.0.1:5174
TL_USB=1 npm run web   # the same, and a USB tablet is linked to it (the dev server has no access key)
npx tsc --noEmit -p tsconfig.web.json && npx tsc --noEmit -p tsconfig.node.json   # typecheck
npm run test:ltc    # LTC decoder test
npm run test:engine # engine tests against a simulated Arena (about 20 seconds)
```

Run only one engine at a time (the app or `npm run web`): both would send to Resolume.

## Use

1. **Set up Resolume:**
   - Preferences › Webserver: enable it (port 8080).
   - Preferences › OSC: enable OSC input (port 7000).
2. **Start Resolume Timeline.** The Arena dot in the app bar turns green when it reaches Resolume, and the layers of the composition appear as rows.
3. **Add clips and automation:**
   - The *Clips* panel lists the composition's clips. Drag them onto their layers.
   - Add lanes from a layer's header or right-click a parameter in the Inspector, and draw keys (double-click a lane).
4. **Set the clock:**
   - In Rig settings, choose the audio inputs for SMPTE A / B.
   - In each timeline's *Edit*, choose *Internal*, *LTC A* or *LTC B* and its start timecode.
   - An LTC timeline plays from the right place as soon as its timecode arrives. With *Follow TC* on, incoming timecode also selects its timeline without GO.
5. **Build the rundown:** add a timeline per song and breaks (`+ Timeline / Break`), and set the BPM and markers.
6. **Showtime:**
   - Switch to **SHOW** (app bar).
   - Press **Space** to play or stop.
   - Press **Enter** or **GO →** to load the next timeline (while playing, press it twice).
   - For a tablet, turn on Rig › **Tablet** and plug it in (or open the link it shows).

Saving: the showfile (`~/Documents/Resolume Timeline/*.rtshow`) autosaves. The open session also
survives a crash or restart (`~/Library/Application Support/Resolume Timeline/session.json`).
