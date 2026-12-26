// Sahaab push sender — Cloudflare Worker (free tier, cron every minute).
// Watches Firestore `pushQueue` (sent == false), looks up each recipient's
// `fcmTokens` in `users/{username}`, sends FCM HTTP v1 web push, then marks
// the queue doc sent. This is what makes message/call alerts arrive when
// Sahaab is fully closed / phone locked (Android PWA + iPhone Home Screen).
//
// SECRET (never commit it): FIREBASE_SERVICE_ACCOUNT_JSON
//   The full JSON of a Firebase service-account private key, stored only as
//   a Cloudflare Worker secret. See README.md in this folder.
// Optional secret: TRIGGER_KEY — if set, manual run needs ?key=<value>.

const PROJECT_ID = "sahaab-30305";
const FIRESTORE = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents`;
const FCM_SEND = `https://fcm.googleapis.com/v1/projects/${PROJECT_ID}/messages:send`;
const APP_URL = "https://smagicmojo.github.io/sahaab/";

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(run(env));
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/run") {
      if (env.TRIGGER_KEY && url.searchParams.get("key") !== env.TRIGGER_KEY) {
        return new Response("Forbidden", { status: 403 });
      }
      const result = await run(env);
      return Response.json(result);
    }
    return new Response("sahaab-push ok", {
      headers: { "content-type": "text/plain" },
    });
  },
};

async function run(env) {
  if (!env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    return { ok: false, error: "Missing secret FIREBASE_SERVICE_ACCOUNT_JSON" };
  }
  const sa = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT_JSON);
  const token = await googleAccessToken(sa);
  const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

  // 1) Unsent queue docs (oldest first, small batch).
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
  if (!queryRes.ok) return { ok: false, step: "query", status: queryRes.status, body: await queryRes.text() };
  const rows = (await queryRes.json()).filter((r) => r.document)
    .sort((a,b)=>(Number(a.document.fields?.created?.integerValue||0))-(Number(b.document.fields?.created?.integerValue||0)));
  // Collapse backlog: only the newest entry per kind+chat+recipients sends,
  // older ones are marked sent so enabling push never floods 40+ alerts.
  const latest = new Map();
  for (const r of rows) { const f=r.document.fields||{};
    latest.set(`${str(f.kind)}|${str(f.convId)}|${arr(f.to).map(str).join(',')}`, r.document.name); }
  let sent = 0, skipped = 0, tokensFound = 0, deliveredTotal = 0; const errors = [];
  for (const row of rows) {
    const doc = row.document;
    const f = doc.fields || {};
    const kind = str(f.kind) || "message";
    const title = str(f.title) || "Sahaab";
    const body = str(f.body) || "New message";
    const recipients = arr(f.to).map(str).filter(Boolean);
    let delivered = 0;
    const isLatest = latest.get(`${kind}|${str(f.convId)}|${recipients.join(',')}`) === doc.name;

    for (const username of recipients) {
      const userRes = await fetch(`${FIRESTORE}/users/${encodeURIComponent(username)}`, { headers: auth });
      if (!userRes.ok) { skipped++; continue; }
      const uf = (await userRes.json()).fields || {};
      const tokens = [...new Set([...arr(uf.fcmTokens).map(str), str(uf.fcmToken)].filter(Boolean))];
      tokensFound += tokens.length; if (!isLatest) continue;
      for (const fcmToken of tokens) {
        const ok = await sendFcm(auth, fcmToken, {
          title, body, kind,
          convId: str(f.convId) || "",
          callId: str(f.callId) || "",
          tag: kind === "call" ? "sahaab-call" : "sahaab-msg-" + (str(f.convId) || ""),
        });
        if (ok) { delivered++; deliveredTotal++; } else { skipped++; errors.push(username); }
      }
    }

    // 2) Mark sent only when delivered, or expired (call 2 min, message
    //    24h). No-token entries stay queued so they deliver once the
    //    recipient enables notifications (v16 fix: was dropped forever).
    const ageMs = Date.now() - (Number(f.created?.integerValue || 0) || Date.now());
    if (!isLatest) { /* collapsed old backlog: mark sent below */ }
    else if (!delivered && ageMs < (kind === "call" ? 120000 : 86400000)) { skipped++; continue; }
    await fetch(`${FIRESTORE}/${doc.name.split("/documents/")[1]}?updateMask.fieldPaths=sent&updateMask.fieldPaths=sentAt&updateMask.fieldPaths=delivered`, {
      method: "PATCH",
      headers: auth,
      body: JSON.stringify({
        fields: {
          sent: { booleanValue: true },
          sentAt: { integerValue: String(Date.now()) },
          delivered: { integerValue: String(delivered) },
        },
      }),
    });
    sent++;
  }
  return { ok: true, sent: deliveredTotal, queueDocs: rows.length, processed: sent, skipped, tokensFound, errors: errors.slice(0,5), reason: deliveredTotal ? undefined : (rows.length ? (tokensFound ? "send failed" : "no device tokens") : "queue empty"), at: new Date().toISOString() };
}

async function sendFcm(auth, token, d) {
  const res = await fetch(FCM_SEND, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      message: {
        token,
        data: { title: d.title, body: d.body, kind: d.kind, convId: d.convId, callId: d.callId, tag: d.tag },
        android: { priority: "high", ttl: d.kind === "call" ? "60s" : "86400s" },
        webpush: {
          headers: { Urgency: "high", TTL: d.kind === "call" ? "60" : "86400" },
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
  if (!res.ok) console.warn("FCM send failed", res.status, await res.text());
  return res.ok;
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
  if (!res.ok) throw new Error("OAuth token failed: " + res.status + " " + (await res.text()));
  return (await res.json()).access_token;
}

function pemToDer(pem) {
  const b64 = pem.replace(/-----BEGIN PRIVATE KEY-----/, "").replace(/-----END PRIVATE KEY-----/, "").replace(/\s+/g, "");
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
