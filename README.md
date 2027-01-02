# app-services

Sign-up that proves who somebody is, limits, App Attest, crash reports, events, daily totals and experiments, for our apps and their Cloudflare Workers.

An app that uses it makes no account until Apple, Google, an emailed code or a texted code has proved who's asking. Nobody signing up sees a captcha or an extra screen. It does what [our sign-up standard](https://github.com/ourostack/.github/blob/main/agents/sign-up-protections.md) asks for.

## Start a new app

[What a new app starts with](https://github.com/ourostack/.github/blob/main/agents/new-app-stack.md) names the languages and kits for its screens and site, and says how sure each choice is. This template is the server.

```sh
npx giget gh:ourostack/app-services/template my-app && cd my-app
npm install
cp .dev.vars.example .dev.vars
npm test
npm run dev
```

[`template/`](template) is a Cloudflare Worker with a D1 database. Before you change a line:

| Ask it for | It answers |
| --- | --- |
| An account with no proof | `403`, "Update Example to make an account. You sign in first now." |
| An account with a made-up or used proof | `401` |
| More than 20 accounts or 20 codes an hour from one network | `429` |
| More than 300 texts or 20,000 emails in a day, from everybody | `503`, and nothing is sent |

Emailed codes stop sooner, at 10 a day for one address and 500 for everybody, so nobody can guess one. After that an email carries only its link, so somebody using up your codes doesn't keep you out. One address gets 5 emails an hour for each network asking, and 30 from all of them. A phone number gets 5 texts an hour and 10 a day, because each one costs money.

Its `.github/sign-up.json` names the test for each, and its `sign-up` workflow checks that file. Change `APP` in `src/index.ts`, and the names and IDs in `wrangler.toml`. [This repository's CI](.github/workflows/ci.yml) starts an app from it on every change and asks it for an account with no proof.

To put it live:

1. `npx wrangler d1 create example`, and put the ID it prints in `wrangler.toml`.
2. `npx wrangler secret put SIGN_IN_SECRET`, with any long random text. It keys the hashes of the codes.
3. For email, turn on Cloudflare Email Sending for your domain, set `EMAIL_FROM`, and set `LINK_HOST` to the domain this Worker answers on. Give the app the Associated Domain `applinks:` and that domain, so emailed links open it. `AccountKit` reads the link.
4. For Sign in with Apple and App Attest, set `APP_ATTEST_ID` to your team and bundle ID. `APPLE_KEY_ID` and the secret `APPLE_KEY_P8` let deleting an account end its Sign in with Apple.
5. For Sign in with Google, set `GOOGLE_CLIENT_ID` to the *web* client ID your Android app asks with. The app gives Google the SHA-256, in hex, of a random nonce, and sends the nonce itself: `{"google": {"idToken", "nonce"}}`. Google is off without it. In the same Google Cloud project, make an *Android* client too, with your package name and the SHA-1 of the key your app is signed with. An app from Google Play is signed with Play's key, so give that one a client as well. Only a Gmail or Google Workspace address opens an account that already has it, because Google can't say who has any other address today.
6. For texts, set `TWILIO_KEY_SID`, `TWILIO_KEY_SECRET` and `TWILIO_VERIFY_SERVICE`. Phone numbers are off without them.
7. `npm run deploy`.

## Add it to a Worker you have

```sh
npm install https://github.com/ourostack/app-services/releases/download/v0.7.0/app-services-0.7.0.tgz
```

Copy the tables under "The rest" in [the template's migration](template/migrations/0001_sign_up.sql), and turn on the `nodejs_compat` flag. If your accounts table isn't `accounts` with an `id`, change what `identities` refers to.

An `identities` table from before 0.2.0 may refuse `google`. SQLite can't change that check, so rebuild the table in a new migration before you turn Google on:

```sql
CREATE TABLE identities_new (
  kind          TEXT NOT NULL CHECK (kind IN ('apple', 'google', 'email', 'phone')),
  subject       TEXT NOT NULL,
  account_id    TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  refresh_token TEXT,
  created_at    TEXT NOT NULL,
  PRIMARY KEY (kind, subject)
);
INSERT INTO identities_new (kind, subject, account_id, refresh_token, created_at) SELECT kind, subject, account_id, refresh_token, created_at FROM identities;
DROP TABLE identities;
ALTER TABLE identities_new RENAME TO identities;
CREATE INDEX identities_account ON identities(account_id);
```

Fill in a `SignIn` once, with your database and the ways people sign in, as [the template](template/src/index.ts) does. Then there are three routes:

```ts
// 1. Send a code.
await sendSignIn(app, request, body.to, body.challenge);     // by email or text, inside the limits

// 2. Sign in with Apple's or Google's token, the code or the link.
const proof = await prove(app, request, body);
const id = await accountFor(db, proof);                      // whoever has an account goes straight in
if (!id) return json({ proof: await keepProof(db, proof) }); // somebody new picks a name next

// 3. Make the account.
const proof = await signUpProof(app, request, body.proof);   // 403 without one, before anything is written
await db.batch([insertAccount, ...identityRows(db, proof, id)]);
```

If that batch fails and `alreadyHasAccount(error)` is true, tell them to sign in again. `identityRows` takes only a proof, so an account made without one has no way in. Run `db.batch(clearExpired(app))` every hour. Change a limit with `limits` in the `SignIn`.

`challenge` is the SHA-256 of a secret the phone keeps, and `verifier` is that secret, so a code works only on the phone that asked for it.

If people sign in on your website too, set `browser: true` and that site's `linkHost` for its requests. The email then says to open the link in the browser where they asked, not on their phone.

## App Attest

Set `appId`, wrap the routes that matter in `proven("account", signIn, handler)`, and add routes for `postChallenge` and `postKey`. The phone calls `/v1/app/challenge` and `/v1/app/keys` unless you give `AppProof` other `paths`. Keys and challenges go in the template's tables, or wherever a `KeyStore` of yours puts them, which then deletes old ones itself. It counts `proof_account_ok`, `proof_account_missing` and so on in `event_counts`, and refuses nobody: refuse only once your counts show real people pass. A phone that can't run App Attest, or Apple being down, never stops anyone.

When a phone has no proof, `AppProofKit` also says how far it got and what stopped it. That's counted as `proof_why_failed_attest_invalid_key`, `proof_why_late_attest` and so on, for all routes together, and says nothing about the phone or the person. **Deploy a server on 0.7.0 or later before you ship an app that has it:** an older one counts those requests as fakes, though it still lets them through.

`testPhone` from `app-services/testing` signs requests in your tests the way a real phone does.

## Daily totals, and PostHog

`addOne(db, "opened")` keeps a day's totals in your own database. `share(db, "opened")` keeps one for PostHog too. An app made before 0.4.0 adds the `shared_counts` table from [the template's migration](template/migrations/0001_sign_up.sql) in a new migration first.

Run `sendShared(db, { app: "example", key })` every hour, in your Worker's `scheduled`. Once a UTC day has been over for an hour, it sends that day's totals as `example_count` events with a `name` and a `count`. A day PostHog didn't take goes again with the next run, under the same IDs, so nothing counts twice.

PostHog hears from your server and never from a phone, so it gets no address, no time of day and no ID. Take only names from a list of your own, since a name is sent as it is. A total of one is still one person. This suits an app about something private. Any other app can send its own events, as below.

`key` is the project key our other apps ship with, and nothing is sent without it. Counting is [on by default](https://github.com/ourostack/.github/blob/main/agents/privacy-and-terms.md#counting-how-an-app-gets-used-is-on-by-default): your privacy page says so before the first total goes, and the app needs no card or question, only one plain switch low down in Settings. With it off, the phone sends no counts; what your server counts by itself goes on, so say that on the page too. If your privacy page already promises more, keep that promise.

## Your own events

An app that isn't about something private can send each event to PostHog as it happens:

- **From an iPhone or a Mac:** `PostHogSender` in `PostHogKit`.
- **From a Worker or a web page:** `sendEvent` from `app-services/events`, which brings none of the sign-up code along. On a page, send nothing when `isRobot(navigator)` is true. A site that already uses PostHog's own library keeps it.

Both hide the sender's address and place, make no profile of a person, and send nothing without a key. A lost event never breaks the app.

To see how fast an app is and how often it fails, report these two:

- **Opening and freezing, on an iPhone:** `AppSpeedReporter` in `DiagnosticsKit`, which hands you Apple's own measurements about once a day.
- **A Worker's requests:** wrap each in `timed`, with the route's pattern, never its address. An app about something private counts them with `shareRequest`, so only the day's totals leave.

```ts
timed("GET /v1/people/:id", () => handler(c), (numbers) => exec.waitUntil(sendEvent({ key }, { event: "example_request", who: "example-server", properties: numbers })));
timed("GET /v1/people/:id", () => handler(c), (numbers) => exec.waitUntil(shareRequest(db, numbers)));
```

## Experiments

One short JSON file, written before it starts, says what is being tried, the guess, what decides it, what mustn't get worse and when it ends. The app, the server and whoever ends it read the same file. `Experiment` in [`server/experiment.ts`](server/experiment.ts) says what each part is for, and [`server/test/nudge.json`](server/test/nudge.json) is one to copy.

1. **Try it on made-up people.** In a clone of this repository, with Node 22.18 or later: `node tools/made-up-people.mjs my-experiment.json`. It says how often 5, 12, 50 or 200 people would show a real difference, and how often it would be fooled. With 14 lines and people whose tastes really differ, it was fooled up to about one time in eight. So use this for things that are cheap to get wrong.
2. **Deal the versions** with `deal` on the web or `Deck` in `ExperimentKit`. Each comes once before any comes again, so all get a fair go with the same person.
3. **Count each go** with `addOne`, under the names `tryNames(experiment)` gives, such as `try.nudge.silly.tapped`. Let your server take only those. TypeScript needs `file as Experiment` for an imported JSON file.
4. **Read it once, when it's over.** Add up the days it ran, then `read(experiment, counts, today)`:

   ```sql
   SELECT name, SUM(count) AS count FROM event_counts WHERE name LIKE 'try.nudge.%' AND day BETWEEN '<from>' AND '<to>' GROUP BY name
   ```

   Each version is better, worse or "can't tell". One that wins taps and clearly makes a guard worse is worse. When most versions beat the one they're compared with, that one is the dud.

Leave the file alone until it's over. Phones that have the old one go on dealing it, and a server with a new one would turn their counts away.

This is for things that change every time, like a line of text. A new screen that should stay the same for one person needs people counted, not goes, and `read` doesn't do that. PostHog's own experiments do.

## The iPhone half

```swift
.package(url: "https://github.com/ourostack/app-services", from: "0.7.0")
```

| Library | What it does |
| --- | --- |
| `AccountKit` | Sign in with Apple's nonce, one field for a phone number or an email, emailed links, and the Keychain |
| `AccountRules` | How that field and a code are read, on their own and without Foundation, for a browser or an Android phone. `AccountKit` brings it along |
| `AppProofKit` | App Attest. `AppProof.proof(method:path:body:)` gives the `X-App-Proof` header, and never holds a request up for more than 1.5 seconds |
| `DiagnosticsKit` | Crash and hang reports from MetricKit, and how fast the app opens |
| `ExperimentKit` | Reads an experiment's file and deals its versions like a shuffled pack |
| `PostHogKit` | Sends the app's own events to PostHog |

It needs iOS 18 or macOS 15.
