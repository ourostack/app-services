import { ApiError } from "./http.ts";

export interface Limit {
  bucket: string;
  max: number;
  windowSeconds: number;
}

/** Generous for real people, tight enough to stop scripts. An app can change any of them in its `SignIn`. */
export const LIMITS = {
  accountsPerIp: { bucket: "acct-ip", max: 20, windowSeconds: 3600 },
  signInsPerIp: { bucket: "signin-ip", max: 100, windowSeconds: 3600 },
  challengesPerIp: { bucket: "challenge-ip", max: 600, windowSeconds: 3600 },
  appKeysPerIp: { bucket: "app-key-ip", max: 60, windowSeconds: 3600 },
  codesPerIp: { bucket: "email-ip", max: 20, windowSeconds: 3600 },
  /** One provider's customer can hold thousands of IPv6 /64s, but they share a /48. */
  codesPerIpBlock: { bucket: "email-block", max: 100, windowSeconds: 3600 },
  /** For an email address this is counted for each network asking, so a stranger can't use up somebody else's. */
  codesPerAddress: { bucket: "email-to", max: 5, windowSeconds: 3600 },
  /** Stops many networks together from flooding one inbox. */
  emailsPerAddress: { bucket: "email-to-all", max: 30, windowSeconds: 3600 },
  /** Six digits can be guessed, given enough codes. Past either of these an email carries only its link. */
  codesPerAddressDay: { bucket: "code-to-day", max: 10, windowSeconds: 86_400 },
  emailedCodesPerDay: { bucket: "code-day", max: 500, windowSeconds: 86_400 },
  textsPerIpDay: { bucket: "text-ip-day", max: 20, windowSeconds: 86_400 },
  /** Everyone's together, so a script with many addresses still can't run up the bill. */
  textsPerDay: { bucket: "text-day", max: 300, windowSeconds: 86_400 },
  /** High, because it stops email for everybody. */
  emailsPerDay: { bucket: "email-day", max: 20_000, windowSeconds: 86_400 },
} satisfies Record<string, Limit>;

export type SignInLimits = Record<keyof typeof LIMITS, Limit>;

export const limitsOf = ({ limits }: { limits?: Partial<SignInLimits> }): SignInLimits => ({ ...LIMITS, ...limits });

/** Who's asking. One home or phone gets a whole IPv6 /64, so it counts as one address. 48 gives the block it's in. */
export function clientIp(request: Request, prefix: 64 | 48 = 64): string {
  const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
  if (!ip.includes(":")) return ip;
  const [head, tail] = ip.toLowerCase().split("::").map((half) => half.split(":").filter(Boolean));
  const groups = tail ? [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill("0"), ...tail] : head;
  return `${groups.slice(0, prefix / 16).map((group) => group.replace(/^0+(?=.)/, "")).join(":")}::/${prefix}`;
}

/**
 * Fixed-window counter in D1. Checks every (limit, subject) pair in one batch
 * and throws 429 if any is over. Counts are incremented even when the request
 * is refused, so hammering does not reset the window. A third value counts for more than one.
 */
export async function enforce(db: D1Database, checks: Array<[Limit, string, number?]>): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  const stmts = checks.map(([limit, subject, count = 1]) => {
    const window = Math.floor(now / limit.windowSeconds);
    const expires = (window + 1) * limit.windowSeconds;
    return db
      .prepare(
        `INSERT INTO rate_limits (key, count, expires_at) VALUES (?1, ?3, ?2)
         ON CONFLICT(key) DO UPDATE SET count = count + ?3
         RETURNING count, expires_at`,
      )
      .bind(`${limit.bucket}:${subject}:${window}`, expires, count);
  });
  const results = await db.batch<{ count: number; expires_at: number }>(stmts);
  results.forEach((res, i) => {
    const row = res.results[0];
    const limit = checks[i][0];
    if (row && row.count > limit.max) {
      const retryAfter = Math.max(1, row.expires_at - now);
      throw new ApiError(429, "rate_limited", "Whoa there, slow down! Try again later.", {
        "retry-after": String(retryAfter),
      });
    }
  });
}

/** Like `enforce`, but answers instead of refusing: false when any limit is over. */
export async function allows(db: D1Database, checks: Array<[Limit, string]>): Promise<boolean> {
  try {
    await enforce(db, checks);
    return true;
  } catch (err) {
    if (err instanceof ApiError && err.status === 429) return false;
    throw err;
  }
}
