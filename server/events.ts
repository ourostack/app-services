/** Where events go. `key` is PostHog's project key, which is public. Nothing is sent without one. */
export type SendTo = { key?: string; host?: string };

/** What a property may hold. Nothing nested, so a whole record can't slip in. */
export type EventValue = string | number | boolean | null | readonly string[] | undefined;

export type AppEvent = {
  event: string;
  /** The ID it's sent under. The same one for everybody means nobody can be told apart. */
  who: string;
  properties?: Record<string, EventValue>;
  /** When it happened, if not now. */
  at?: Date;
  /** Let PostHog keep a profile for this `who`, for an app that says it does. Off unless you ask. */
  profile?: boolean;
};

export const POSTHOG_HOST = "https://us.i.posthog.com";

/** What every event says, so PostHog stores neither the sender's address nor a guess at the place. It stores the address with any event that names none. */
export const HIDDEN = { $geoip_disable: true, $ip: "0.0.0.0" } as const;

/**
 * Sends one event to PostHog, from a Worker or a web page, and says whether PostHog took it. It never throws, so a lost
 * event can't break what it was about. In a Worker, pass the promise to `waitUntil`.
 *
 * On a page, don't send from a test or for a robot: see `isRobot`. An app about something private sends nothing from a
 * page or a phone, and uses `share` and `sendShared` instead.
 */
export async function sendEvent({ key, host = POSTHOG_HOST }: SendTo, { event, who, properties, at = new Date(), profile = false }: AppEvent, send: typeof fetch = fetch): Promise<boolean> {
  if (!key) return false;
  try {
    const answer = await send(`${host.replace(/\/+$/, "")}/i/v0/e/`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        api_key: key,
        event,
        distinct_id: who,
        timestamp: at.toISOString(),
        properties: { ...properties, ...(profile ? {} : { $process_person_profile: false }), ...HIDDEN },
      }),
    });
    return answer.ok;
  } catch {
    return false;
  }
}

/** Whether a page is being read by a robot or a test. Pass `navigator`. */
export const isRobot = ({ userAgent, webdriver }: { userAgent: string; webdriver?: boolean }): boolean =>
  // Cubot is a make of phone.
  webdriver === true || /bot|crawl|spider|slurp|headless|lighthouse|preview/i.test(userAgent.replace(/cubot/gi, ""));

/** How one request went. `route` is the pattern your code matched, such as `GET /v1/people/:id`, and never the address itself. */
export type RequestNumbers = { route: string; status: number; failed: boolean; ms: number };

/**
 * Runs a request's handler and reports how it went. An answer of 500 or more failed, and so did an error, unless it
 * says its own status below that, as `ApiError` does for a refusal. It passes the answer
 * or the error on unchanged, without waiting for the report. In a Worker, `report` passes its own promise to `waitUntil`.
 *
 * A Worker's clock moves only while it waits for something, so `ms` is the waiting, not the work in between.
 */
export async function timed(route: string, handle: () => Promise<Response>, report: (numbers: RequestNumbers) => unknown): Promise<Response> {
  const from = Date.now();
  let status = 500;
  try {
    const answer = await handle();
    status = answer.status;
    return answer;
  } catch (error) {
    const own = (error as { status?: unknown } | null | undefined)?.status;
    if (typeof own === "number") status = own;
    throw error;
  } finally {
    try {
      Promise.resolve(report({ route, status, failed: status >= 500, ms: Date.now() - from })).catch(() => {});
    } catch {
      // The request matters, not its report.
    }
  }
}
