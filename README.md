# Sahaab Messenger

WhatsApp-like messenger for a small team. Username + PIN login, no phone number.
Admin: **@xalume** (only admin sees the Admin Panel).

Live app (after GitHub Pages is enabled): https://smagicmojo.github.io/sahaab/

## Features
- 1-to-1 chats and groups, connect by searching a username
- Duplicate username shows "already used"
- Voice notes, photos, documents, polls, reactions
- Reply, forward, edit, delete, star, search
- Read ticks, typing indicator, online / last seen
- Status (24h), disappearing messages, mute / archive / pin
- Extra: AI chat summary, AI smart replies, AI translate (Malayalam / English / Arabic / Hindi),
  shared team tasks inside chats, scheduled messages
- Admin panel for @xalume: users, online, remove user, groups control
- No calling yet (planned later with Papa's P2P calling app)

## Important: team sync needs one free Firebase step
GitHub Pages only hosts the app files; it cannot store chats between phones.
Without a backend the app runs in **Local Mode** (one device only, for testing).
For real team sync, connect a free Firebase project (Spark plan, no card):

1. Go to https://console.firebase.google.com and create a project (e.g. `sahaab`).
2. Add a **Web app** (`</>` icon) and copy the `firebaseConfig` values.
3. Paste them into `config.js` in this repo (replace the empty strings).
   The web `apiKey` is a public project identifier, not a private secret.
4. In Firebase Console: **Authentication → Sign-in method → enable Email/Password**.
   (Sahaab uses `username@sahaab.local` internally; users only see username + PIN.)
5. **Firestore Database → Create database** (production mode).
6. **Firestore → Rules**: paste the contents of `firestore.rules` and Publish.
7. Open the app, register `@xalume` first (admin), then share the link with the team.

Notes:
- Photos / voice notes / files are stored inside Firestore, max ~850KB each,
  so the free plan is enough for a small team.
- Admin "Remove user" deletes the Sahaab profile and removes them from chats.
  To fully block login, also delete that user in Firebase Console → Authentication.
- PIN reset: a web app cannot safely change another user's password.
  Delete the user in Firebase Console → Authentication and ask them to register again.

## GitHub Pages
Repo **Settings → Pages → Build and deployment → Deploy from a branch → `main` / (root)**.
Then the app is public at https://smagicmojo.github.io/sahaab/ — team members
open the link in any browser, no Muse account needed. Add to Home Screen to use like an app.
