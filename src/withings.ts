// Optional Withings support: reads scale weigh-ins through Withings' public API.
//
// Withings has no personal key. The owner signs in once at /withings/connect,
// which gives a 3-hour access token and a refresh token that changes each time
// it's used. Both are kept encrypted in KV. Everything here is separate from the
// Garmin client, so a Withings problem can't affect the Garmin tools.

import type { Env } from "./env";
import { addDays, arr, compact, num, obj, round, str } from "./util";

const DEFAULT_API_URL = "https://wbsapi.withings.net";
const TOKEN_KV_KEY = "withings:tokens";
const REFRESH_MARGIN_MS = 5 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_PAGES = 20;
const LB_PER_KG = 2.2046226218;
const INVALID_TOKEN = new Set([100, 101, 102, 200, 343, 401]);

const WEIGHT = 1;
const FAT_PERCENT = 6;
const MUSCLE_KG = 76;

export class WithingsError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "WithingsError";
  }
}

interface Tokens {
  access: string;
  refresh: string;
  expiresAt: number; // epoch ms
}

let memory: Tokens | null = null;
let inflight: Promise<Tokens> | null = null;

export function withingsConfigured(env: Env): boolean {
  return Boolean(env.WITHINGS_CLIENT_ID?.trim() && env.WITHINGS_CLIENT_SECRET?.trim());
}

export class WithingsClient {
  private readonly apiUrl: string;

  constructor(private readonly env: Env) {
    this.apiUrl = (env.WITHINGS_API_URL || DEFAULT_API_URL).replace(/\/+$/, "");
  }

  /** Swap the one-time code from the sign-in page for tokens. The code lasts 30 seconds. */
  async connect(code: string, redirectUri: string): Promise<void> {
    const tokens = await this.requestTokens({ grant_type: "authorization_code", code, redirect_uri: redirectUri });
    await this.save(tokens);
  }

  /** One row per day, using the day's first weigh-in. Newest day first. */
  async dailyWeights(startDate: string, endDate: string) {
    if (!withingsConfigured(this.env)) {
      throw new WithingsError("Withings isn't set up on this connector. Add WITHINGS_CLIENT_ID and WITHINGS_CLIENT_SECRET in Cloudflare, then open /withings/connect on the connector's address.");
    }
    const zone = this.env.TIMEZONE || "UTC";
    const seconds = (date: string) => Math.floor(Date.parse(`${date}T00:00:00Z`) / 1000);
    // Ask for a day either side, then filter by the owner's local date.
    const query = {
      action: "getmeas",
      meastypes: [WEIGHT, FAT_PERCENT, MUSCLE_KG].join(","),
      startdate: String(seconds(addDays(startDate, -1))),
      enddate: String(seconds(addDays(endDate, 2))),
    };

    const byDay = new Map<string, { at: number; row: Record<string, unknown>; weighIns: number }>();
    let uncertain = 0;
    let offset: string | undefined;
    let complete = false;
    for (let page = 0; page < MAX_PAGES; page++) {
      const body = await this.call("/measure", { ...query, ...(offset ? { offset } : {}) });
      for (const item of arr(body.measuregrps)) {
        const group = obj(item);
        const at = num(group.date);
        const weight = measure(group, WEIGHT);
        if (at === null || weight === null) continue;
        if (group.category === 2) continue; // a goal, not a weigh-in
        const local = localParts(at, zone);
        if (local.date < startDate || local.date > endDate) continue;
        if (group.attrib === 1) {
          uncertain++; // Withings isn't sure which household member this was
          continue;
        }
        const known = byDay.get(local.date);
        const weighIns = (known?.weighIns ?? 0) + 1;
        if (known && known.at <= at) {
          known.weighIns = weighIns;
          continue;
        }
        const muscle = measure(group, MUSCLE_KG);
        byDay.set(local.date, {
          at,
          weighIns,
          row: compact({
            date: local.date,
            time: local.time,
            weight_lb: round(weight * LB_PER_KG, 1),
            weight_kg: round(weight, 2),
            fat_pct: round(measure(group, FAT_PERCENT), 1),
            muscle_lb: muscle === null ? null : round(muscle * LB_PER_KG, 1),
          }),
        });
      }
      const next = num(body.offset);
      if (!body.more || next === null) {
        complete = true;
        break;
      }
      offset = String(next);
    }

    const days = [...byDay.values()]
      .sort((a, b) => b.at - a.at)
      .map(({ row, weighIns }) => (weighIns > 1 ? { ...row, weigh_ins_that_day: weighIns } : row));
    const weights = days.map((day) => (day as { weight_lb?: number }).weight_lb).filter((v): v is number => typeof v === "number");
    return compact({
      start_date: startDate,
      end_date: endDate,
      days_with_weight: days.length,
      average_weight_lb: weights.length ? round(weights.reduce((a, b) => a + b, 0) / weights.length, 1) : null,
      skipped_uncertain_weigh_ins: uncertain || null,
      incomplete: complete ? null : "There were more weigh-ins than one request can return. Use a shorter range.",
      days: days.length ? days : null,
    });
  }

  // ---- requests -------------------------------------------------------------

  private async call(path: string, form: Record<string, string>): Promise<Record<string, unknown>> {
    let tokens = await this.tokens();
    let reply = await this.post(path, form, tokens.access);
    if (INVALID_TOKEN.has(reply.status)) {
      tokens = await this.refresh(tokens);
      reply = await this.post(path, form, tokens.access);
    }
    if (reply.status !== 0) throw statusError(reply.status);
    return reply.body;
  }

  private async post(path: string, form: Record<string, string>, bearer?: string) {
    let response: Response;
    try {
      response = await fetch(this.apiUrl + path, {
        method: "POST",
        headers: bearer ? { Authorization: `Bearer ${bearer}` } : {},
        body: new URLSearchParams(form),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      const why = error instanceof Error && error.name === "TimeoutError" ? "timed out" : "network error";
      throw new WithingsError(`Could not reach Withings (${why}). Try again in a moment.`);
    }
    // Withings normally answers HTTP 200 and puts the real result in `status`.
    let data: Record<string, unknown>;
    try {
      data = obj(await response.json());
    } catch {
      throw new WithingsError(`Withings returned an unreadable answer (HTTP ${response.status}).`, response.status);
    }
    return { status: num(data.status) ?? (response.ok ? -1 : response.status), body: obj(data.body) };
  }

  // ---- tokens ---------------------------------------------------------------

  private async tokens(): Promise<Tokens> {
    if (memory && fresh(memory)) return memory;
    const stored = await this.load();
    if (!stored) throw new WithingsError("Withings isn't connected yet. Open /withings/connect on the connector's address and sign in.");
    memory = stored;
    return fresh(stored) ? stored : this.refresh(stored);
  }

  private async refresh(stale: Tokens): Promise<Tokens> {
    inflight ??= this.doRefresh(stale).finally(() => {
      inflight = null;
    });
    return inflight;
  }

  private async doRefresh(stale: Tokens): Promise<Tokens> {
    // Another copy of the Worker may already have refreshed.
    const stored = await this.load();
    if (stored && stored.access !== stale.access && fresh(stored)) return (memory = stored);
    const tokens = await this.requestTokens({ grant_type: "refresh_token", refresh_token: (stored ?? stale).refresh });
    await this.save(tokens);
    return tokens;
  }

  private async requestTokens(grant: Record<string, string>): Promise<Tokens> {
    const reply = await this.post("/v2/oauth2", {
      action: "requesttoken",
      client_id: (this.env.WITHINGS_CLIENT_ID ?? "").trim(),
      client_secret: (this.env.WITHINGS_CLIENT_SECRET ?? "").trim(),
      ...grant,
    });
    if (reply.status === 601 || reply.status >= 500 && reply.status < 600) throw statusError(reply.status);
    const access = str(reply.body.access_token);
    const refresh = str(reply.body.refresh_token);
    if (reply.status !== 0 || !access || !refresh) {
      throw new WithingsError(`Withings refused the sign-in (status ${reply.status}). Check the client ID and secret in Cloudflare, then open /withings/connect again.`, reply.status);
    }
    return { access, refresh, expiresAt: Date.now() + (num(reply.body.expires_in) ?? 10_800) * 1000 };
  }

  private async load(): Promise<Tokens | null> {
    const raw = await this.env.OAUTH_KV.get(TOKEN_KV_KEY);
    if (!raw) return null;
    try {
      const { iv, data } = JSON.parse(raw) as { iv: string; data: string };
      const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unhex(iv) }, await this.key(), unhex(data));
      return JSON.parse(new TextDecoder().decode(plain)) as Tokens;
    } catch {
      return null; // the client secret changed, so the owner has to sign in again
    }
  }

  private async save(tokens: Tokens): Promise<void> {
    memory = tokens;
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await this.key(), new TextEncoder().encode(JSON.stringify(tokens)));
    await this.env.OAUTH_KV.put(TOKEN_KV_KEY, JSON.stringify({ iv: hex(iv), data: hex(new Uint8Array(data)) }));
  }

  private async key(): Promise<CryptoKey> {
    const secret = new TextEncoder().encode(`withings-tokens\u0000${(this.env.WITHINGS_CLIENT_SECRET ?? "").trim()}`);
    return crypto.subtle.importKey("raw", await crypto.subtle.digest("SHA-256", secret), "AES-GCM", false, ["encrypt", "decrypt"]);
  }
}

function fresh(tokens: Tokens): boolean {
  return tokens.expiresAt - Date.now() > REFRESH_MARGIN_MS;
}

function statusError(status: number): WithingsError {
  if (status === 601) return new WithingsError("Withings is rate-limiting requests. Wait a few minutes and try again.", status);
  if (INVALID_TOKEN.has(status)) return new WithingsError("Withings no longer accepts this sign-in. Open /withings/connect on the connector's address and sign in again.", status);
  return new WithingsError(`Withings returned an error (status ${status}). Try again later.`, status);
}

function measure(group: Record<string, unknown>, type: number): number | null {
  for (const item of arr(group.measures)) {
    const m = obj(item);
    const value = num(m.value);
    const unit = num(m.unit);
    if (m.type === type && value !== null && unit !== null) return value * 10 ** unit;
  }
  return null;
}

function localParts(epochSeconds: number, timeZone: string): { date: string; time: string } {
  const text = new Intl.DateTimeFormat("sv-SE", { timeZone, dateStyle: "short", timeStyle: "short" }).format(epochSeconds * 1000);
  return { date: text.slice(0, 10), time: text.slice(11, 16) };
}

function hex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function unhex(text: string): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(text.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(text.slice(i * 2, i * 2 + 2), 16);
  return out;
}
