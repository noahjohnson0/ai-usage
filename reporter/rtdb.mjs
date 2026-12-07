// Minimal Firebase Realtime Database REST client for the live daemon. Signs in
// as a service account (reporter/secrets.local.json LIVE_DB_SA) that can only
// manage the Realtime Database, with an OAuth token minted from its key.
import crypto from "node:crypto";

const SCOPES = "https://www.googleapis.com/auth/firebase.database https://www.googleapis.com/auth/userinfo.email";
const b64u = (b) => Buffer.from(b).toString("base64url");

export function rtdb(url, sa) {
  let token = null;
  let expires = 0;

  async function auth() {
    if (token && Date.now() < expires - 300_000) return token;
    const iat = Math.floor(Date.now() / 1000);
    const head = b64u(JSON.stringify({ alg: "RS256", typ: "JWT", kid: sa.private_key_id }));
    const claims = b64u(
      JSON.stringify({ iss: sa.client_email, scope: SCOPES, aud: "https://oauth2.googleapis.com/token", iat, exp: iat + 3600 })
    );
    const sig = crypto.sign("RSA-SHA256", Buffer.from(`${head}.${claims}`), sa.private_key).toString("base64url");
    const r = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${head}.${claims}.${sig}` }),
      signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) throw new Error(`token ${r.status}`);
    const j = await r.json();
    token = j.access_token;
    expires = Date.now() + j.expires_in * 1000;
    return token;
  }

  async function call(method, path, body) {
    const r = await fetch(`${url}/${path}.json`, {
      method,
      headers: { Authorization: `Bearer ${await auth()}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) throw new Error(`${method} ${path} ${r.status}`);
    return r.json();
  }

  return {
    get: (path) => call("GET", path),
    patch: (path, body) => call("PATCH", path, body),
  };
}

// Server-side increment, so a bump adds to whatever the database holds.
export const inc = (n) => ({ ".sv": { increment: n } });
export const now = { ".sv": "timestamp" };
