// The one-time Withings sign-in: /withings/connect asks for the owner passphrase,
// sends the owner to Withings, and /withings/callback stores the result.

import { escape, matches, page, recordFailure, tooManyFailures } from "./authorize";
import type { Env } from "./env";
import { WithingsClient, WithingsError, withingsConfigured } from "./withings";

const DEFAULT_AUTHORIZE_URL = "https://account.withings.com/oauth2_user/authorize2";
const COOKIE = "__Host-withings-state";
const STATE_SECONDS = 10 * 60;

export async function handleWithings(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  // Withings checks that this address answers when the app is registered, which
  // happens before the owner has a client ID and secret to save.
  if (url.pathname === "/withings/callback" && !url.search) {
    return page("Withings callback", "<p>This address is ready. Open <code>/withings/connect</code> to sign in.</p>");
  }
  if (!withingsConfigured(env) || !env.OWNER_PASSPHRASE || env.OWNER_PASSPHRASE.length < 16) {
    return page("Withings isn't set up yet", "<p>Add <code>WITHINGS_CLIENT_ID</code> and <code>WITHINGS_CLIENT_SECRET</code> as secrets in Cloudflare, then open this page again.</p>", 503);
  }
  if (url.pathname === "/withings/connect" && request.method === "GET") return form();
  if (url.pathname === "/withings/connect" && request.method === "POST") return start(request, env, url);
  if (url.pathname === "/withings/callback" && request.method === "GET") return finish(request, env, url);
  return new Response("Not found", { status: 404 });
}

function form(error?: string, status = 200): Response {
  return page(
    "Connect your Withings scale",
    `<p>Enter your owner passphrase. You'll then sign in to Withings and allow read access to your measurements.</p>
${error ? `<p class="error" role="alert">${escape(error)}</p>` : ""}
<form method="post" autocomplete="off">
  <label for="passphrase">Owner passphrase</label>
  <input id="passphrase" name="passphrase" type="password" required autofocus autocapitalize="off" spellcheck="false">
  <div class="buttons"><button class="primary">Continue to Withings</button></div>
</form>`,
    status,
  );
}

async function start(request: Request, env: Env, url: URL): Promise<Response> {
  const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
  if (await tooManyFailures(env, ip)) return form("Too many wrong attempts. Wait 15 minutes, then try again.", 429);
  const attempt = String((await request.formData()).get("passphrase") ?? "");
  if (!(await matches(attempt, env.OWNER_PASSPHRASE))) {
    await recordFailure(env, ip);
    return form("That passphrase isn't right.", 401);
  }

  // The signed state proves the reply belongs to this sign-in, in this browser.
  const payload = `${crypto.randomUUID()}.${Math.floor(Date.now() / 1000) + STATE_SECONDS}`;
  const state = `${payload}.${await sign(env, payload)}`;
  const target = new URL(env.WITHINGS_AUTHORIZE_URL || DEFAULT_AUTHORIZE_URL);
  target.search = new URLSearchParams({
    response_type: "code",
    client_id: (env.WITHINGS_CLIENT_ID ?? "").trim(),
    scope: "user.metrics",
    redirect_uri: `${url.origin}/withings/callback`,
    state,
  }).toString();
  return new Response(null, {
    status: 303,
    headers: {
      Location: target.toString(),
      "Set-Cookie": `${COOKIE}=${state}; Path=/; Max-Age=${STATE_SECONDS}; HttpOnly; Secure; SameSite=Lax`,
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    },
  });
}

async function finish(request: Request, env: Env, url: URL): Promise<Response> {
  const state = url.searchParams.get("state") ?? "";
  if (!(await validState(request, env, state))) {
    return page("Sign-in expired", "<p>Open <code>/withings/connect</code> and start again, in the same browser.</p>", 400);
  }
  const headers = new Headers({ "Set-Cookie": `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax` });
  const code = url.searchParams.get("code");
  if (!code) return page("Withings wasn't connected", "<p>Access wasn't allowed at Withings. Open <code>/withings/connect</code> to try again.</p>", 400, headers);
  try {
    await new WithingsClient(env).connect(code, `${url.origin}/withings/callback`);
  } catch (error) {
    if (!(error instanceof WithingsError)) throw error;
    return page("Withings wasn't connected", `<p>${escape(error.message)}</p>`, 502, headers);
  }
  return page("Withings is connected", "<p>You can close this page. Claude can now read your weigh-ins.</p>", 200, headers);
}

async function validState(request: Request, env: Env, state: string): Promise<boolean> {
  const cookie = (request.headers.get("Cookie") ?? "").split(/;\s*/).find((part) => part.startsWith(`${COOKIE}=`));
  if (!state || cookie !== `${COOKIE}=${state}`) return false;
  const [id, expires, signature] = state.split(".");
  if (!id || !expires || !signature || Number(expires) < Date.now() / 1000) return false;
  return matches(signature, await sign(env, `${id}.${expires}`));
}

async function sign(env: Env, text: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(`withings-state\u0000${env.OWNER_PASSPHRASE}`), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(text)));
  return [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
}
