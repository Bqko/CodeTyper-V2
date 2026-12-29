# CodeTyper V2

CodeType is a browser-based coding and typing practice app built primarily for
beginners. Its goal is to help learners explore coding basics, understand what
real code snippets do through explanations, and build confidence reading and
typing code. Users can also track their typing speed and accuracy and earn
rewards as they improve.

## Features

- Practise JavaScript, Python, Java, and SQL snippets across Easy, Medium,
  Hard, Master, and Legend difficulties.
- Browse the snippet library, filter by language and difficulty, and read
  explanations for supported snippets.
- Track WPM, accuracy, elapsed time, and errors while typing. Review a
  speed-over-time chart after each run.
- Use keyboard-focused typing controls, optional auto-indent, and visible
  feedback for mistakes, including incorrect Enter keys.
- Earn XP, levels, ranks, and achievements for practice. Reading a snippet
  explanation can also award XP.
- View your player profile, statistics, level progress, and unlocks.
- Customize your avatar, site theme, code font, font size, caret, and typed
  character styles. Some cosmetic choices unlock as you level up.
- Use light/dark mode and optional practice animations.
- Export a backup code for your progress and import it in another browser.

## Run locally

CodeType is a static website and does not need a build step or package
installation. Serve the project directory over HTTP so the browser can load
`snippets.json`:

1. Open the project folder in Visual Studio Code.
2. Start a local web server for the folder, for example with the Live Server
   extension.
3. Open `index.html` through that server.

Opening the HTML file directly with `file://` may prevent the snippet library
from loading.

## Project structure

| File | Purpose |
| --- | --- |
| `index.html` | Home page and app introduction |
| `practice.html` | Typing practice, results, ranks, and achievements |
| `snippets.html` | Searchable/filterable snippet library and explanations |
| `profile.html` | Player profile, statistics, levels, and progress backup |
| `customize.html` | Avatar and typing-appearance customization |
| `snippets.json` | Snippet content organized by language and difficulty |
| `highlight.js` | Syntax tokenization for code snippets |
| `home-slider.js` | Sliding snippet preview on the home page |
| `snippet-tools.js` | Shared snippet loading and display helpers |
| `progress.js` | XP, levels, achievements, profile data, and backup tools |
| `appearance.js` | Appearance options, unlocks, and avatar rendering |
| `theme.js` | Light/dark mode |
| `style.css` | Shared site layout, components, and themes |
| `my-snippets.html` | Your own private snippets: list, editor, practice link |
| `custom-snippets.js` | Saving, checking, and limits for custom snippets |
| `cloud-sync.js` | Optional Google sign-in and cloud save (Firebase) |
| `race.html` / `race.js` | Multiplayer races: quick match lobbies and private rooms |
| `database.rules.json` | Security rules for the multiplayer Realtime Database |
| `firebase-config.js` | Your Firebase project settings (placeholders until set up) |
| `firestore.rules` | Security rules to publish in Firebase |
| `images/` | Image assets |

## Progress and accounts

Progress and preferences are saved in the browser's `localStorage`, which is
the working copy and keeps everything working offline. The profile backup code
moves that data between browsers by hand.

Optionally, players can **sign in with Google** on the Profile page to sync
their progress, settings, avatar, and custom snippets across devices. This is
off until you complete the setup below.

## Cloud save (optional)

Cloud save uses Firebase (Google sign-in + one Firestore document per player,
`users/{uid}`). It needs no server of your own. Players who never sign in are
unaffected, and the Firebase library is only downloaded for people who have
signed in (and on the Profile page).

### Setup (about 10 minutes)

1. Go to the [Firebase console](https://console.firebase.google.com), create a
   project, and add a **Web app** (the `</>` icon). Copy the config values.
2. **Authentication > Sign-in method:** enable **Google**.
3. **Authentication > Settings > Authorized domains:** add the domain you
   deploy to (for example `yourname.github.io` or `yourapp.onrender.com`).
   `localhost` is already allowed.
4. **Firestore Database:** create a database (production mode), then open the
   **Rules** tab, paste the contents of `firestore.rules`, and **Publish**.
5. Put your values in `firebase-config.js` (`apiKey`, `authDomain`,
   `projectId`, `appId`). These are not secrets; the Firestore rules are what
   protect each player's data.
6. Deploy. The Profile page now shows **Sign in with Google**.

Before publishing to the public, add a short privacy policy and fill in the
OAuth consent screen (Google Cloud console) with your app name and support email.

### How syncing works

- The saved bundle is the same one the backup code uses (`BACKUP_KEYS` in
  `progress.js`), stored as one document per player. Only the bundle, a revision
  number, and a timestamp are stored. The email address is not saved.
- Each browser remembers the cloud revision and a fingerprint of its own data at
  the last sync. That tells it who changed: only this browser (upload), only
  the cloud (download), or both / first sign-in (merge).
- Merging never loses progress: numbers keep the higher value (XP, runs, best
  WPM, plays), records keep the best WPM and fastest time, achievements and
  studied lists are combined, and custom snippets from both sides are kept.
  Settings use the cloud copy.
- Every write is a transaction, and the rules require the revision to go up by
  exactly one, so two devices cannot silently overwrite each other.
- Changes are uploaded within a few seconds. A page reloads once to show newer
  cloud data, except while typing practice or an unsaved snippet form is open.
- If a different account signs in on a browser that holds someone else's
  progress, the player is asked whether to add it or replace it.
- **Sign out and clear this device** uploads first, then removes local progress
  (for shared computers).

Limits: XP merges use the higher value, so XP earned separately on two devices
before their first sync is not added together. Progress is still trusted from
the browser, so this is not tamper-proof and should not feed a public leaderboard.

## Multiplayer races (optional)

`race.html` has live races where everyone types the same snippet.

- **Quick match:** you are placed in an open lobby (or a new one is opened).
  The countdown (20 s) starts when a 2nd player arrives, and anyone can still
  join until it reaches zero. Then the lobby is locked and the race begins.
  2 to 10 players per race.
- **Race with friends:** create a private room and share its link. Only people
  with the link can join (the room cannot be listed or found), and it locks
  after its countdown (30 s) in the same way. You can pick the language and
  difficulty.
- After a race you choose what is next: another quick match, or the menu.
- Races give no XP, records, or achievements, and you need to be signed in.

### Setup (after the cloud save setup above)

1. Firebase console > **Realtime Database > Create database**. Pick a region
   and start in **locked mode**.
2. Open its **Rules** tab, paste the contents of `database.rules.json`
   (replace everything, about 22 KB), and **Publish**.
3. Copy the database address shown at the top of the **Data** tab into
   `databaseURL` in `firebase-config.js` (US databases use the default
   `https://<project>-default-rtdb.firebaseio.com`; other regions look different).
4. Deploy. A **Race** link appears in the menu of every page.

### How it works

- Lobbies live in `publicLobbies/{id}` (any signed-in player can list them,
  which is how matchmaking finds a lobby with room) and `privateLobbies/{id}`
  (only players inside can read them, and the id is a long random string that
  only the invitation link contains).
- Each lobby holds the snippet id, the `players`, a `startAt` time, and each
  player's `progress`. Players sit in numbered **seats** (`players/0` to
  `players/9`). Realtime Database rules cannot count children, so the limit of
  10 is built into the data: the rules only accept seats 0 to 9, and a player
  can only take a free seat (and only one). Progress is sent about 4 times a second, so everybody
  sees live lanes.
- The countdown is a server time. The first player to notice 2 players writes
  `startAt` (the database lets only one succeed). If players leave and fewer
  than 2 remain, it is cancelled. After `startAt` the rules refuse new players,
  so the lock does not depend on anyone's browser. "At least 2 players" for the
  countdown means two seats are occupied.
- The finishing time is a server timestamp, so the ranking cannot be faked by
  changing a computer's clock. Players who close the tab before the race starts
  are removed automatically.
- Two players who open a lobby at the same moment are merged: the one in the
  newer lobby moves to the older one.
- Countdown lengths and the race time limit can be changed with
  `window.CODETYPER_RACE = { quickCountdown: 20, friendsCountdown: 30, raceLimit: 300 }`
  before `race.js` loads (the rules allow countdowns up to 60 s).

Limits: names and avatars are shown to other players (the name is your profile
name; "Player XXXX" if you never set one, and your email is never shared).
Typing speed is reported by the browser, so races are for fun and not tamper
proof. Abandoned private rooms leave a few bytes behind; public lobbies older
than 20 minutes are cleaned up automatically.

## Deployment

The current app is static and can be deployed using GitHub Pages or as a static
site on Render. Publish the project files together, including `snippets.json`,
the shared JavaScript files, the stylesheet, and the `images/` directory.

## Technology

- HTML
- CSS
- Vanilla JavaScript
- JSON snippet data
- Browser `localStorage` for local progress and preferences
- Firebase Authentication and Firestore (optional cloud save)
- Firebase Realtime Database (optional multiplayer races)