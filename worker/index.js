// Sahaab push sender — Cloudflare Worker (free tier, cron every minute).
// Watches Firestore `pushQueue` (sent == false), looks up each recipient's
// `fcmTokens` in `users/{username}`, sends FCM HTTP v1 push, then marks
// the queue doc sent. This is what makes message/call alerts arrive when
// Sahaab is fully closed / phone locked (Android app + iPhone Home Screen).
//
// SECRET (never commit it): FIREBASE_SERVICE_ACCOUNT_JSON
//   The full JSON of a Firebase service-account private key, stored only as
//   a Cloudflare Worker secret. See README.md in this folder.
// Optional secret: TRIGGER_KEY — if set, manual run needs ?key=<value>.
//
// v2 fix (error 1101): the first version fetched users/{username} once per
// queue doc and PATCHed every doc — with an 84-doc backlog that is 170+
// subrequests, over the Cloudflare free-plan limit of 50 per invocation,
// so fetch() threw and /run returned "error code: 1101". This version
// caches each recipient's tokens (team is small), marks docs sent with ONE
// Firestore :commit batch, caps FCM sends per run, and wraps everything in
// try/catch so /run always returns JSON diagnostics instead of 1101.

const PROJECT_ID = "sahaab-30305";
const FIRESTORE = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents`;
const FCM_SEND = `https://fcm.googleapis.com/v1/projects/${PROJECT_ID}/messages:send`;
const APP_URL = "https://smagicmojo.github.io/sahaab/";
const MAX_USER_LOOKUPS = 15; // distinct recipients per run (subrequest guard)
const MAX_FCM_SENDS = 25;    // FCM sends per run (subrequest guard)

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(run(env).catch((e) => console.warn("sahaab-push cron", String(e))));
  },
  async fetch(request, env) {
    try {
      const url = new URL(request.url);
      if (url.pathname === "/run") {
        if (env.TRIGGER_KEY && url.searchParams.get("key") !== env.TRIGGER_KEY) {
          return new Response("Forbidden", { status: 403 });
        }
        return Response.json(await run(env));
      }
      return new Response("sahaab-push ok", {
        headers: { "content-type": "text/plain" },
      });
    } catch (e) {
      return Response.json({ ok: false, step: "fetch", error: errText(e) }, { status: 200 });
    }
  },
};

async function run(env) {
  let step = "secret";
  try {
    if (!env || !env.FIREBASE_SERVICE_ACCOUNT_JSON) {
      return { ok: false, step, error: "Missing secret FIREBASE_SERVICE_ACCOUNT_JSON" };
    }
    let sa = JSON.parse(String(env.FIREBASE_SERVICE_ACCOUNT_JSON).trim());
    if (typeof sa === "string") sa = JSON.parse(sa); // double-encoded paste
    if (!sa || !sa.client_email || !sa.private_key) {
      return { ok: false, step, error: "Secret JSON missing client_email/private_key" };
    }

    step = "oauth";
    const token = await googleAccessToken(sa);
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

    // 1) Unsent queue docs (small batch; cron drains any backlog).
    step = "query";
    const queryRes = await fetch(`${FIRESTORE}:runQuery`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        structuredQuery: {
          from: [{ collectionId: "pushQueue" }],
          where: {
            fieldFilter: {
              field: { fieldPath: "sent" },
              op: "EQUAL",
              value: { booleanValue: false },
            },
          },
          limit: 100,
        },
      }),
    });
    if (!queryRes.ok) {
      return { ok: false, step, status: queryRes.status, body: (await safeText(queryRes)).slice(0, 500) };
    }
    const queryJson = await queryRes.json().catch(() => null);
    if (!Array.isArray(queryJson)) {
      return { ok: false, step, error: "runQuery did not return an array", body: JSON.stringify(queryJson).slice(0, 500) };
    }
    const rows = queryJson.filter((r) => r && r.document && r.document.name)
      .sort((a, b) => createdMs(a.document.fields) - createdMs(b.document.fields));

    // Collapse backlog: only the newest entry per kind+chat+recipients
    // sends; older ones are marked sent so enabling push never floods.
    const latest = new Map();
    for (const r of rows) {
      const f = r.document.fields || {};
      latest.set(`${str(f.kind)}|${str(f.convId)}|${arr(f.to).map(str).join(",")}`, r.document.name);
    }

    step = "send";
    const userCache = new Map(); // username -> tokens[] (ONE fetch per user)
    const markWrites = []; const deadTokens = []; // {username, token}       // Firestore :commit writes (ONE subrequest)
    const errors = [];
    let skipped = 0, tokensFound = 0, deliveredTotal = 0, fcmSends = 0, processed = 0;

    async function tokensFor(username) {
      if (userCache.has(username)) return userCache.get(username);
      if (userCache.size >= MAX_USER_LOOKUPS) return null; // leave queued
      let tokens = [];
      try {
        const userRes = await fetch(`${FIRESTORE}/users/${encodeURIComponent(username)}`, { headers: auth });
        if (userRes.ok) {
          const uf = ((await userRes.json().catch(() => ({}))) || {}).fields || {};
          tokens = [...new Set([...arr(uf.fcmTokens).map(str), str(uf.fcmToken)].filter(Boolean))];
        } else {
          errors.push(`user ${username}: HTTP ${userRes.status}`);
        }
      } catch (e) {
        errors.push(`user ${username}: ${errText(e)}`);
      }
      userCache.set(username, tokens);
      tokensFound += tokens.length;
      return tokens;
    }

    for (const row of rows) {
      const doc = row.document;
      const f = doc.fields || {};
      const kind = str(f.kind) || "message";
      const title = str(f.title) || "Sahaab";
      const body = str(f.body) || "New message";
      const recipients = arr(f.to).map(str).filter(Boolean);
      const isLatest = latest.get(`${kind}|${str(f.convId)}|${recipients.join(",")}`) === doc.name;
      let delivered = 0;
      let deferred = false; // hit a per-run cap: leave queued for next minute

      if (isLatest) {
        for (const username of recipients) {
          const tokens = await tokensFor(username);
          if (tokens === null) { deferred = true; continue; }
          for (const fcmToken of tokens) {
            if (fcmSends >= MAX_FCM_SENDS) { deferred = true; continue; }
            fcmSends++;
            const r = await sendFcm(auth, fcmToken, {
              title, body, kind,
              convId: str(f.convId) || "",
              callId: str(f.callId) || "",
              tag: kind === "call" ? "sahaab-call" : "sahaab-msg-" + (str(f.convId) || ""),
            });
            if (r.ok) { delivered++; deliveredTotal++; }
            else { skipped++; errors.push(`fcm ${username}: ${r.error}`); if(/UNREGISTERED|NOT_FOUND|invalid.*token/i.test(r.error)) deadTokens.push({username, token: fcmToken}); }
          }
        }
      }

      // Mark sent only when delivered, collapsed-old, or expired (call
      // 2 min, message 24h). No-token/deferred entries stay queued so
      // they deliver once the recipient enables notifications.
      const ageMs = Date.now() - (createdMs(f) || Date.now());
      if (deferred && !delivered) { skipped++; continue; }
      if (isLatest && !delivered && ageMs < (kind === "call" ? 120000 : 86400000)) { skipped++; continue; }
      markWrites.push({
        update: {
          name: doc.name,
          fields: {
            sent: { booleanValue: true },
            sentAt: { integerValue: String(Date.now()) },
            delivered: { integerValue: String(delivered) },
          },
        },
        updateMask: { fieldPaths: ["sent", "sentAt", "delivered"] },
      });
      processed++;
    }

    // 2) Mark all processed docs sent in ONE batch commit.
    for (const d of deadTokens) markWrites.push({
      transform: { document: `projects/${PROJECT_ID}/databases/(default)/documents/users/${encodeURIComponent(d.username)}`,
        fieldTransforms: [{ fieldPath: "fcmTokens", removeAllFromArray: { values: [{ stringValue: d.token }] } }] } });
    let commitStatus = null;
    if (markWrites.length) {
      step = "commit";
      try {
        const commitRes = await fetch(`${FIRESTORE}:commit`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ writes: markWrites }),
        });
        commitStatus = commitRes.status;
        if (!commitRes.ok) errors.push(`commit: HTTP ${commitRes.status} ${(await safeText(commitRes)).slice(0, 300)}`);
      } catch (e) {
        errors.push(`commit: ${errText(e)}`);
      }
    }

    return {
      ok: true,
      sent: deliveredTotal,
      queueDocs: rows.length,
      processed,
      skipped,
      tokensFound,
      userLookups: userCache.size,
      fcmSends,
      commitStatus,
      errors: errors.slice(0, 5),
      reason: deliveredTotal ? undefined
        : (rows.length ? (tokensFound ? "send failed" : "no device tokens") : "queue empty"),
      at: new Date().toISOString(),
    };
  } catch (e) {
    return { ok: false, step, error: errText(e), at: new Date().toISOString() };
  }
}

async function sendFcm(auth, token, d) {
  try {
    const res = await fetch(FCM_SEND, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        message: {
          token,
          data: { title: d.title, body: d.body, kind: d.kind, convId: d.convId, callId: d.callId, tag: d.tag },
          android: { priority: "high", ttl: d.kind === "call" ? "90s" : "86400s" },
          webpush: {
            headers: { Urgency: "high", TTL: d.kind === "call" ? "90" : "86400" },
            notification: {
              title: d.title, body: d.body,
              icon: APP_URL + "icon.svg",
              badge: APP_URL + "icon.svg",
              tag: d.tag,
              renotify: true,
              requireInteraction: d.kind === "call",
              vibrate: d.kind === "call" ? [300, 150, 300, 150, 300] : [200, 100, 200],
            },
            fcm_options: { link: APP_URL + (d.convId ? "?chat=" + encodeURIComponent(d.convId) : "") },
          },
        },
      }),
    });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status} ${(await safeText(res)).slice(0, 200)}` };
    return { ok: true };
  } catch (e) {
    return { ok: false, error: errText(e) };
  }
}

// --- Google service-account OAuth (RS256 JWT -> access token) ---
async function googleAccessToken(sa) {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = b64url(JSON.stringify({
    iss: sa.client_email,
    scope: "https://www.googleapis.com/auth/datastore https://www.googleapis.com/auth/firebase.messaging",
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  }));
  const unsigned = `${header}.${claims}`;
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToDer(sa.private_key),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned));
  const jwt = `${unsigned}.${b64urlBytes(new Uint8Array(sig))}`;
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: jwt,
    }),
  });
  if (!res.ok) throw new Error("OAuth token failed: HTTP " + res.status + " " + (await safeText(res)).slice(0, 300));
  const data = await res.json().catch(() => ({}));
  if (!data.access_token) throw new Error("OAuth response missing access_token");
  return data.access_token;
}

function pemToDer(pem) {
  const b64 = String(pem).replace(/\\n/g, "\n")
    .replace(/-----BEGIN PRIVATE KEY-----/, "")
    .replace(/-----END PRIVATE KEY-----/, "")
    .replace(/\s+/g, "");
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}
function b64url(s) { return b64urlBytes(new TextEncoder().encode(s)); }
function b64urlBytes(bytes) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
// Firestore REST field helpers
function str(v) { return v && typeof v.stringValue === "string" ? v.stringValue : ""; }
function arr(v) { return v && v.arrayValue && Array.isArray(v.arrayValue.values) ? v.arrayValue.values : []; }
function createdMs(f) {
  const c = f && f.created;
  if (!c) return 0;
  if (c.integerValue !== undefined) return Number(c.integerValue) || 0;
  if (c.doubleValue !== undefined) return Number(c.doubleValue) || 0;
  if (c.timestampValue) return Date.parse(c.timestampValue) || 0;
  return 0;
}
function errText(e) { return String((e && e.message) || e).slice(0, 500); }
async function safeText(res) { try { return await res.text(); } catch { return ""; } }
