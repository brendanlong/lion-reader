# Security-Critical Code Map

This is the index of the code where a mistake becomes a vulnerability (XSS, SSRF,
auth bypass, cross-user data leak) rather than a bug. **If you review or modify
anything listed here, treat the bold invariants as hard requirements** and read
the linked per-directory doc; the code comments carry the mechanics.

Reporting a vulnerability: email self@brendanlong.com. Do not open a public issue
for an unpatched vulnerability.

---

## Threat model

Feed and article content is **fully attacker-controlled** (anyone can publish a
feed a user subscribes to, or have a user save an arbitrary URL). Users are
**mutually untrusted**: entries and feeds are shared at the DB level for storage
efficiency, but nothing else may cross between users — not read state, tags,
notes, saved articles, or the fact that another user subscribes to something.
Every authenticated API surface (tRPC, Wallabag, Google Reader, MCP, save
extensions, OAuth 2.1) must enforce the same authorization model. The server
fetches user-influenced URLs and must never be usable to reach internal services.

---

## 1. Untrusted HTML — XSS

**Docs:** `src/server/html/CLAUDE.md` · **Code:** `src/server/html/`, `native/sanitizer/`

- **Every HTML field rendered to a user is sanitized in the services layer, on
  every read, never on the client.** New `dangerouslySetInnerHTML` sinks render
  only already-sanitized content; new read paths funnel through the services-layer
  chokepoints.
- **Never render feed-controlled text (titles, authors, feed names) as HTML.**
- Any change to the sanitizer's allow-lists or transforms needs a security review.
- **Feed markup can't reach the app's styles**: no `style`, and `class` keeps
  only names the reader CSS styles. Otherwise a feed could hide content or lay
  an invisible link over the app.
- **Keep the defense-in-depth headers** (`securityHeaders` in `next.config.ts`:
  anti-framing, `nosniff`, `Referrer-Policy`, HSTS in production).
- **CSP is the backstop** (`src/server/http/csp.ts`, applied in `src/proxy.ts`;
  directive rationale in `csp.ts`). Dynamic routes get a strict per-request nonce
  policy. The statically prerendered `(public)` pages (`isPublicStaticPath`) can't
  carry a nonce and get a relaxed policy, so **they must render zero
  user-supplied HTML**: anything rendering untrusted HTML lives under `(spa)`.
- **The native app's reader view** (`kmp/androidApp/.../reader/`, its document
  from `kmp/shared/.../reader/ReaderDocument.kt`) renders the same
  sanitized HTML in a WebView beside the app's tokens. **The only scripts in that
  document are our bundled `scroll-detect.js` and `narration.js`**; its CSP
  (`ReaderDocument.kt`) allows no fetch/XHR/WebSocket, `base`, or form targets.
  Allow-listed embeds run only in their sandboxed cross-origin frames. No file or
  content access; the one message channel is limited to the asset origin's main
  frame, the app reads only layout, narration text and taps from it, and calls
  back only `lionNarration.highlight` with numbers, null and booleans of its own,
  `lionNarration.selectedParagraph()` (read as an integer or null),
  `lionNarration.replaceArticle` with the same article HTML a page load gets
  (`readerContent`, passed as a JSON-quoted string, so nothing in it is ever
  evaluated as script by the app) and `window.scrollTo` with numbers of its own.
  Every navigation leaves for the browser. Header text (title, byline) enters only via
  `escapeHtml`, and the title links to the entry only when it's http(s) (`webUrl`,
  which also gates the link menu, Open original and Share). Loosening any of this
  needs a security review.
- **The account export's pages** (`src/server/services/library-export.ts`) open
  from disk with no CSP behind them. Bodies are only the services layer's
  sanitized output, every other field goes through `escapeHtml`, and a URL becomes
  an href only if it's http(s).
- **The native app's share target** (`ShareActivity`) is exported, so any app can
  hand it a link or a file to save. That stays bounded because only http(s) links
  are taken, the server fetches through the SSRF guard and sanitizes on read, and
  nothing goes back to the caller. **It must never forward the incoming intent or
  its extras, and reads a shared file only from another app's `content://`
  provider** (`copySharedFile`): it reads with the app's own permissions, so a
  `file://` or own-provider URI would upload the app's private files, tokens
  included.
- **Analytics reports a closed vocabulary, never a URL** (`src/lib/analytics/`;
  no third-party script). **Adding a route to `paths.ts` is a security
  decision** — ask what that URL and title can contain.

## 2. SSRF

**Docs:** `src/server/http/CLAUDE.md` · **Code:** `src/server/http/ssrf.ts`

- **Every fetch of a user-influenced URL goes through `fetchWithSsrfProtection`**,
  never `fetch`/`undici` directly. No caller can opt out of its per-hop checks.
- **The guard itself rejects non-http(s) schemes** on the initial URL and every
  redirect hop (`assertAllowedScheme`), rather than leaving it to the underlying fetch.
- Content-source plugins that fetch hardcoded public hosts (GitHub, Bluesky, arXiv,
  LessWrong, Google Docs/Drive) use the guard too, so a refactor that makes a host
  user-influenced can't regress into SSRF (#1265). Keep it that way.

## 3. WebSub

**Code:** `src/server/feed/websub.ts`, `src/server/feed/websub-notification.ts`, `src/app/api/webhooks/websub/`

- **Content pushes are authenticated by HMAC over the raw request bytes** (algorithm
  allowlist, timing-safe compare). Never trust pushed content without it.
- Hub URLs are fetched through the SSRF guard. **The weak `isPrivateHostname` in
  `websub.ts` is only for our own callback URL — never reuse it for untrusted URLs.**
- **A hub can't make us ingest faster than polling would** (#2254): anyone can publish
  a feed naming their own hub, so a push is charged the entries it would create or
  change against a per-feed budget (`websubPush`). An over-budget push is acknowledged
  and dropped, and the poll that recovers its entries runs no sooner than
  `MIN_FETCH_INTERVAL_SECONDS` (or the plugin's minimum) after the last poll, and never
  before a failing feed's backoff — never `scheduleFeedRefreshNow`, or pushes become a
  way to make us poll.

## 4. Sessions & authentication

**Docs:** `src/server/auth/CLAUDE.md` · **Code:** `src/server/auth/`

- **The session cookie stays `HttpOnly`, `Secure` (prod), `SameSite=Lax`**; tokens
  are 32 random bytes, stored only as SHA-256 hashes.
- **Any credential change revokes the user's other sessions** — password change,
  and linking/unlinking a social provider (`src/server/services/oauth-accounts.ts`
  says why a failed revoke doesn't undo the change). The one exception is the
  email-match link inside `processOAuthCallback`, an ordinary sign-in; it says why.
- **Proving the address claims an unverified account**: a verified provider
  sign-in (`claimUnverifiedAccount`) or a password reset removes every other way
  in (password, links, sessions, tokens, grants), so whoever registered the
  address first can't keep access once its owner shows up (pre-account takeover).
- **An email-verification link only works for the signed-in account it was sent
  to** (`services/account-email.ts`), or the address's owner could verify the
  registrant's account just by clicking it. Every surface gates an unverified
  user through `isSignupConfirmed`.
- **Setting or changing the password deletes the user's Wallabag token grants** in
  the same transaction.
- **A long-lived authenticated connection re-checks its credential periodically**
  and closes once it's revoked or expired, as the SSE stream does on every heartbeat
  (`src/app/api/v1/events/route.ts`).
- **Password endpoints are rate-limited per IP and per account** (change-password
  included), and verify through `verifyEmailPassword` / `verifyUserPassword`
  (`auth/password.ts`), which pay the argon2 cost even for a missing user (#1267).
  **Never add an early return that skips argon2.**
- **`processOAuthCallback` refuses to link or create an account from an
  unverified provider email.**
- **Keep the Apple id_token signature check** (`oauth/apple.ts`): nothing else
  verifies the signature.
- **OAuth `state` is bound to the initiating browser** by an `HttpOnly` cookie the
  callback routes require (`oauth/state-cookie.ts`, fail-closed; #1263). The Redis
  state alone doesn't tie the callback to a browser. Google's `extension-save` mode
  is the one exemption (`oauth/google.ts` says why).

## 5. Token scopes & tRPC authorization

**Docs:** `src/server/auth/CLAUDE.md` · **Code:** `src/server/trpc/trpc.ts`

- **Authorization is fail-closed.** `protectedProcedure` is session-only; token
  access is opt-in via `scopedProtectedProcedure(scope)`.
- **`scopedUnconfirmedProcedure` is only for the caller's own account/confirmation
  state (`auth.me`), never user content**, or tokens would bypass the signup
  confirmation gate.
- **Every read and mutation is scoped to the authenticated user** (`user_id`
  predicate or the `visible_entries`/`user_feeds` views). Never fetch by an input id
  without a user predicate (IDOR).

## 6. OAuth 2.1 server & MCP auth

**Docs:** `src/server/oauth/CLAUDE.md` · **Code:** `src/server/oauth/`,
`src/app/(spa)/oauth/`, `src/app/api/mcp/`, `src/server/auth/credential.ts`

- PKCE mandatory; auth codes single-use, expiring, and client/redirect bound;
  `redirect_uri` exact-match; refresh rotation with reuse detection; client secrets
  hashed; RFC 8707 audience enforced at use.
- **Revoking is deleting, down a foreign-key chain:** consent grant → token grant
  (`oauth_token_grants`, one per authorization) → its tokens, each link
  `ON DELETE CASCADE`. Delete the grant (or the consent), never only token rows: a
  rotation or code exchange racing the delete inserts into the same grant, and the
  foreign key's row lock is what makes the cascade catch it or the insert fail.
  Only Wallabag's token grants have no consent grant (a `CHECK`), so every other
  one can be revoked from Connected Apps.
- **The consent POST re-validates scopes/redirect/client server-side — never trust
  the form.**
- **Every authorization shows the consent screen, and it names the redirect URI's
  host.** Anyone can register a client, or host a metadata document, named
  "Claude", so the screen leads with where the code goes and labels every client
  but our app and the vendored ones (off loopback) unverified
  (`src/server/oauth/client-identity.ts`, which Connected Apps shares). Never skip it for a client the user approved before: a
  client can register several redirect URIs, so an approval for a harmless one
  would silently send codes to another.
- **OAuth access tokens are accepted only by the resource their audience names.**
  **Only the pinned first-party app client (`app-client.ts`) may be minted the
  `/api/v1` audience** — dynamic registration lets any client request any scope, so
  the audience is the gate. Wallabag's tokens are told apart by their client
  (`WALLABAG_CLIENT_ID`), and only the Wallabag API accepts them.
- The keys published in `/.well-known/assetlinks.json` (`ANDROID_APP_CERT_SHA256`,
  `ANDROID_DEBUG_APP_CERT_SHA256`) decide which installed apps receive that client's
  codes; the debug redirect path is accepted only while it has a published key.
  **List only keys we control — never Android's default debug key**, whose password
  is public.
- **Never hand a code to an app by package name** (an `intent:` link, a button on
  the callback page): any app can claim a package name the real app isn't installed
  under. The one exception is a loopback issuer (`isLoopbackUrl`) in local
  development, which accepts the debug redirect without a key and hands it to the
  debug build (`OpenInDebugApp`).

## 7. Cross-user data isolation

**Docs:** `src/server/CLAUDE.md` · **Code:** `src/server/services/`, `migrations/schema.sql`

- **Per-user state (read/star/tags/notes/saved, subscription existence) is always
  joined per user**; entries and feeds are shared rows.
- **Entry visibility is gated at insert time**: `user_entries` rows are created only
  for content currently in a feed when the user subscribes or a fetch runs, never
  for older content.
- **Collection membership is a visibility arm, so adding an article must never grant
  access**: `addEntriesToCollection` inserts only articles already in the user's
  `visible_entries`, a collection id is accepted only if the user owns it, and
  `subscription_entries`' (#1846) foreign keys, to the owner's subscription and to
  the owner's own `user_entries` row, stop any membership from crossing users
  (`services/collections.ts`).
- **A tag's and Uncategorized's rows (`tag_entries`) come only from a user's own
  memberships and live tags** (`reached_tag_lists`), and a list page joins them on
  the user as well as the list id: Uncategorized's list id is the user's id, and a
  tag id from the request must never reach another user's rows (`listRowsOf`).
- AI summaries are keyed `(user_id, content_hash)`.
- **The search service (`native/search`) holds every user's entry text and never
  decides visibility**: callers must pass the owners a user's subscriptions cover
  (and the ids of entries they see through no active owner) and re-check every
  hit against `visible_entries`, so a stale or wrong document costs a result, never
  shows one. It has no public address (`fly.search.toml`), and every route but
  `/health` needs `SEARCH_SERVICE_TOKEN`.

## 8. Companion APIs (Wallabag, Google Reader, MCP, save extensions, Discord bot)

**Docs:** `src/server/CLAUDE.md` (Compat API Integer IDs) · **Code:**
`src/app/api/wallabag/`, `src/app/api/greader.php/`, `src/server/wallabag/`,
`src/server/google-reader/`, `src/server/mcp/`, `src/server/discord/`

- These require signup confirmation plus `reader:full-access` (or MCP scope), and
  authenticate by hashed-token lookup. The Discord bot is the exception on scope:
  `/link` accepts a token with any of `SAVE_ARTICLE_SCOPES` (a Discord OAuth link
  needs none), and since it saves through the service layer rather than tRPC, it
  checks confirmation itself (`resolveDiscordUser`). Each Wallabag and Google
  Reader handler authenticates itself, so `compat-route-auth.test.ts` sends every
  one a request without credentials; a handler that is public by design is listed
  there.
- **Stored links are only ever http(s), for every API, not just these**
  (`src/server/http/linkable-url.ts`): each write of an entry link, image or
  unsubscribe URL, or a feed's site URL, stores `linkableUrl`'s normalized
  `href` or nothing, so a feed's `<link>javascript:…</link>` reaches no client
  that renders it outside our CSP. Feed URLs are stored, and looked up, as
  `normalizeFeedUrl` (that href without its fragment); `createSubscription`
  refuses any that isn't http(s). These APIs and
  the OPML/library exports still pass every link through `linkableUrl` on the
  way out, which also covers values stored before these checks.
- **The secretless Wallabag token endpoint is pinned to the `wallabag` client_id**
  (`WALLABAG_CLIENT_ID`): it shares token tables with the OAuth server, so honoring a
  caller-supplied client_id would let it rotate or mint another client's tokens.
- **Every resolver that reverses a client-supplied integer id takes a `userId` and
  scopes its lookup** (#1268) — never seek the shared `entries` table unscoped.
- **The browser extension accepts a token only from an `/extension/callback` that
  echoes a one-time `state` it issued, on the origin it issued it for, and sends a
  token only to the origin that issued it** (`extension/src/constants.js`, #1771):
  otherwise a link with an attacker's token, or a server-URL change, would send
  the user's saves to someone else.
- **The extension's token is minted only by the Connect button on
  `/extension/connect`** (a tRPC mutation: a POST, which no cross-site page can
  send with the `SameSite=Lax` session cookie), **never on loading a page**: any
  site can link a signed-in user to one, cookie included (#2210). The one
  exception is `/extension/save`, which extension versions before 1.1.0 use:
  it still saves and mints on a GET.

## 9. Webhooks & admin

**Code:** `src/server/email/mailgun.ts`, `src/app/api/webhooks/email/mailgun/`,
`src/server/services/billing.ts`, `src/app/api/webhooks/stripe/`, `src/app/(spa)/admin/`

- Mailgun webhook: HMAC-SHA256 signature + timestamp freshness + Redis nonce replay
  protection. Keep all three.
- Stripe webhook: `constructEvent` checks the signature and timestamp. It needs no
  nonce because the handler takes only the customer id from the event and re-reads
  that customer's subscriptions from Stripe, so a replay changes nothing. **Never
  set a plan from an event's payload.** A Stripe customer maps to exactly one user
  (`users.stripe_customer_id` is unique), and Checkout and the portal are only ever
  opened for the signed-in user's own customer.
- **Admin authorization is checked server-side on every admin procedure**
  (`adminProcedure`), never only in the UI.
- Post-auth redirect targets from query params go through `safeRedirectPath`
  (same-origin paths only).

## 10. Unauthenticated paid work (demo narration)

**Code:** `src/app/api/prerecorded-speech/`, `src/server/services/prerecorded-speech.ts`,
`src/server/services/demo-narration.ts`

- `/api/prerecorded-speech/:key` has no session yet can synthesize speech on the
  server's key, so **it only synthesizes keys in the server-built demo catalog,
  never accepts text, voice, or model from the request, and never synthesizes a
  chunk without caching it on disk** (which bounds synthesis to once per chunk per
  machine start; `prerecorded-speech.ts` covers the failure backoff).

## 11. Framework attack surface

**Code:** `src/proxy.ts`

- **We use no React server functions (`"use server"`), and the proxy 405s every
  POST that Next could treat as a server-function call** (any POST not to one
  of our POST route handlers, or carrying `Next-Action`), so Next's
  server-function decoder (the CVE-2025-55182 RCE entry point) stays out of
  reach even if a dependency ships a server function. Adding one of our own
  means removing that check; a new POST route handler must be added to the
  proxy's list (the proxy tests enforce it).

## 12. User files & object storage

**Docs:** `src/server/CLAUDE.md` (Stored Objects) · **Code:**
`src/server/services/stored-objects.ts`, `src/server/storage/s3.ts`,
`src/server/trpc/http.ts`, `src/server/file/`

- **An SVG never moves to the public bucket**: served from the bucket's origin it
  would run its scripts, so it stays inline for the sanitizer to judge on every
  read (`rewrite_urls` in `native/sanitizer/core/src/absolutize.rs`, which
  judges the type by the image's bytes, never its declared type).
- **The public bucket has no access control, so a user's object's key is its
  only secret**: it's keyed under its entry's id (`entryObjectsPrefix`), which
  only users who can see the entry learn. Never key a user's object by anything
  guessable.
- **The archive bucket must be private and distinct from the public one**
  (`isArchiveAvailable`): its keys are derived from entry ids clients see.
- **Upload endpoints bypass the proxy (`UPLOAD_PATHS`), so they make their
  procedure's credential checks before reading the body** and bound its size
  themselves (`serveUpload`).
- **PDFs are converted only out of process** (`src/server/file/pdf-to-markdown.ts`),
  since one hostile page can take gigabytes and only a separate process lets the
  kernel cap that.
