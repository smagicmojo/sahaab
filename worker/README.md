# Sahaab push sender (Cloudflare Worker, free)

This tiny Worker is the missing server piece for **closed-app notifications**:
every minute it reads unsent docs from Firestore `pushQueue`, looks up each
recipient's `fcmTokens`, sends Firebase Cloud Messaging (FCM) web push, and
marks the queue doc `sent:true`. The VAPID **public** key is already in
`../config.js`; the private sending key must never be in this repo.

## What Papa must do (one time, ~10 minutes, free, no card)

### 1. Get the Firebase service-account key (private — keep it secret)
1. Firebase Console → project **sahaab-30305** → ⚙ Project settings →
   **Service accounts** tab.
2. **Generate new private key** → download the JSON file.
3. ⚠️ This file is a master key. Do **not** send it in chat, do **not**
   commit it to GitHub. It goes only into the Cloudflare secret below.

### 2. Create a free Cloudflare account + Worker
1. https://dash.cloudflare.com/sign-up — free plan, email + password.
2. Left menu **Workers & Pages → Create → Create Worker**.
3. Name it **`sahaab-push`** → Deploy (the default hello-world is fine).
4. **Edit code**: delete everything, paste the full contents of
   [`index.js`](index.js) from this folder → **Deploy**.

### 3. Add the secret
Worker → **Settings → Variables and Secrets → Add**:
- Type: **Secret**
- Name: `FIREBASE_SERVICE_ACCOUNT_JSON`
- Value: paste the **entire contents** of the downloaded JSON file.
- Save / Deploy.

### 4. Add the every-minute schedule
Worker → **Settings → Triggers → Cron Triggers → Add** → `* * * * *`
(every minute) → Save.

### 5. Test
1. Open the Worker URL (like `https://sahaab-push.<your-name>.workers.dev/`)
   — should say “Sahaab push worker OK”.
2. In Sahaab on each phone: Profile → **Enable notifications** → Allow
   (iPhone: first Safari → Share → Add to Home Screen, open that icon).
3. Close Sahaab fully, lock the phone, ask someone to message/call —
   alert should arrive within about a minute (cron interval).

## Notes / honest limits
- Free Cloudflare Workers: 100,000 requests/day — cron every minute is
  1,440/day, far inside free.
- Delay: up to ~1 minute because of the cron check (not instant like
  WhatsApp). Calls also ring instantly if the app is open.
- Android APK (WebView) cannot receive Web Push; use the browser/Home
  Screen Sahaab for notifications, or a future native FCM build.
- If a queue doc has no recipient token (notifications never enabled),
  it is still marked sent so the queue does not grow forever.
