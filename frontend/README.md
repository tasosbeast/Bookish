# Bookish frontend

Requires Node.js 22.12+ and the existing Express API with a migrated PostgreSQL database. Install backend dependencies and configure its root `.env` as described in [the project README](../README.md).

```sh
# Terminal 1, project root
npm run dev

# Terminal 2, project root
npm ci --prefix frontend
npm run dev --prefix frontend
```

Open http://localhost:5173. The API defaults to http://localhost:3000/api. Copy `frontend/.env.example` to `frontend/.env` to override `VITE_API_BASE_URL` and restart Vite. This variable is public build configuration, never a secret. Set the backend's `CLIENT_ORIGIN` to the exact frontend origin. Development on localhost uses `SameSite=Strict` without requiring HTTPS. The production split-origin Render deployment uses `SameSite=None; Secure` for `/api/auth` refresh cookies so that reloads can restore the in-memory access token across distinct `*.onrender.com` origins. `CLIENT_ORIGIN` must match the exact frontend URL. Do not configure a `Domain` attribute targeting `onrender.com` as it is a public suffix. A custom single-domain or same-site setup (e.g. `app.example.com` and `api.example.com`) can later use a stricter same-site policy.

Production builds fail when `VITE_API_BASE_URL` is missing, preventing a deployed bundle from silently using the localhost development API. Set it to the public HTTPS API URL including `/api` before running `npm run build --prefix frontend`. `VITE_AVATAR_ALLOWED_HOSTS` is optional and must match the API `AVATAR_ALLOWED_HOSTS` value; both default to the same exact Gravatar and `lh3`–`lh6.googleusercontent.com` hosts. An invalid value fails the Vite config, including production builds.

## Behavior

- Discovery keeps `q`, `genre`, `sort`, `order` and `page` in the URL; search submits with Enter or the search button. Changing filters resets pagination. Genre labels come directly from API books and link to filtering; there is no fabricated genre catalog. Requests are cancelled and stale results discarded on navigation/filter changes.
- Details use the public paginated reviews and authenticated `GET /api/user-books/:bookId` for exact personal data. Missing entries on a list page never mean the reader has no review. Shelf and review writes refetch affected data; clearing a rating is disabled when a review exists. Likes use PUT and DELETE only.
- Detail forms remain mounted during likes, review pagination and refresh failures. Edited fields retain their drafts; untouched fields follow refreshed server values. Drafts are scoped to the current book and reader and are not persisted across leaving the page or reloading the browser.
- My books provides all three statuses and All, with bounded pagination and exact personal reads before editing. There is no unsupported delete-review or remove-book action.
- Empty catalogs and missing covers are represented honestly. No fixtures or sample success responses are embedded in the application.

## Authentication

Access tokens are kept only in memory. Restoration performs refresh followed by `/auth/me`. All cookie-changing auth requests include credentials and `X-Bookish-CSRF: 1`. A same-origin Web Lock serializes refresh, login, signup and logout across tabs; each tab also coalesces its refresh promise. Cancelling one request does not abort that shared refresh, so a rotated refresh cookie is still applied. Tabs obtain their own access token with sequential cookie rotation. A storage marker and BroadcastChannel communicate account changes/logout without persisting tokens or profile data. In-flight results from an old account are discarded. Local logout remains in effect if its network request fails; the error is shown because server revocation is then unconfirmed. Sign-out removes this browser's Web Push subscription, including the server record via `DELETE /api/push/subscriptions`, while the access token is still valid. That cleanup is limited to about three seconds and aborted afterward so a slow or hung unsubscribe cannot leave the reader signed in. This device becomes signed out locally before waiting for the auth lock, so a refresh already in flight cannot keep the reader authenticated; the server revocation request runs when the lock is free. An expired access token is refreshed before the delete when the refresh finishes inside that limit. A revoked session also drops this browser's push subscription: refresh rejected with 401 (including while restoring a reopened page), or an invalidated access token, cannot call the authenticated delete, so only the browser subscription is removed. Missing support, a missing subscription, or an unsubscribe failure does not block sign-out.

**Interrupted sign-out.** Bookish stores a logout intent tied to the login that initiated it. If the tab closes before the API confirms revocation, the intent survives. On the next load or browser reconnect, Bookish is guest immediately and retries revocation in the background. Tabs share one queued or active background revocation per API. A reconnect while recovery is running leaves shared demand; a surviving tab can act on it even if the original tab closes. A newer login, even by the same reader, supersedes the retry. An older logout can adopt a newer pending intent in the same login scope, but a response confirms only the intent it sent. Confirmed sign-outs are not retried. Bookish aborts the logout fetch after 10 seconds and holds the auth lock until the fetch settles. Stale refresh results are discarded; if another login superseded the refresh, the tab restores the newer session automatically.

An older logout cannot overwrite a newer login after push cleanup. Cleanup follows the newest signed-out marker even if the observing tab is already signed out, and skips removal if a newer login supersedes it during lookup. Bookish stores endpoint fingerprints, not endpoint URLs or credentials. It marks an endpoint before asking the browser to remove it, and binds an endpoint to an opaque login scope before its first registration POST. On explicit enable, a legacy or other login's endpoint is retired; Bookish checks that the browser exposes a distinct replacement before registering it. If removal hangs or the browser still returns the retired endpoint, enabling fails with a retryable error. Bookish reads the active subscription again after credential lookup and checks the fingerprint and scope under the auth lock at dispatch. Neither native unsubscribe nor the registration HTTP response holds the lock.

**Web Push recovery.** Enabling waits at most five seconds for prior cleanup. If a same-tab disable has already started removing the old endpoint, Account shows pending delivery and finishes the current enable once cleanup settles without posting the old endpoint. Bookish does not retry failed enables in the background or run recovery as another account. On recovery failure, Account allows a direct retry. An operation that never settles can leave delivery unconfirmed. A registration sent before logout or disable cannot be unsent; an old server record may remain until later delivery cleanup.

Current browsers on HTTPS or localhost with Web Locks and localStorage are required for sign-in; unavailable coordination fails closed. An expired access token may trigger one refresh and one request replay. Validation errors, network/server errors, revoked sessions and invalid unexpired tokens are never blindly refreshed. JWT expiration is used only for refresh scheduling; authorization remains server-verified. A lost refresh response cannot be retried indefinitely because the backend deliberately revokes reused refresh tokens; sign in again if restoration fails.

## Checks

```sh
npm test --prefix frontend
npm run build --prefix frontend
```

Tests cover within-tab coalescing, shared-lock serialization, cross-tab logout, memory-only credentials, refresh failures, one-retry limits, account changes and cancellation. The root integration suite covers real PostgreSQL, including the focused personal-book read addition. See the root README for the dedicated `_test` database commands; never run integration fixtures against development or production. CI runs both frontend checks and the backend suites.

The mounted React regression test also checks draft retention through delayed likes, review pagination, shelf writes, failed refreshes and retries, including field synchronization and account/book isolation. It uses jsdom with mocked HTTP responses and does not require or modify a database.

`npm run preview --prefix frontend` previews the production bundle at port 5173 after building (stop the dev server first). Vite's preview server is for local verification, not production hosting.

For manual browser checks, start the dedicated migrated test database, set `TEST_DATABASE_URL` to it, and run `node tests/browser-server.js` from the project root. The harness prints disposable reader credentials and a signup identity and serves the real API on port 3001. Launch Vite with `VITE_API_BASE_URL=http://localhost:3001/api` (stop an existing Vite server on 5173 first). Its 20 books span two genres; the reader has 13 shelf entries, and their existing review is behind 12 newer public reviews. All fixtures exist only in the dedicated test database.

In the harness terminal, enter `fail-next-read` to fail exactly one book-detail GET, or `fail-next-write` to fail one shelf/review POST. The injected response is an explicit 503, while other requests still use the real Express/Prisma API. Repeating a like command after its follow-up read fails also verifies idempotent PUT/DELETE behavior. These controls do not exist in the production API.

For a background process, write the same command to the temporary `controlFile` path printed at startup (for example, `Set-Content -LiteralPath '<printed path>' -Value 'fail-next-read'` in PowerShell). Use the printed path from the current run. To finish, enter or write `stop`, or use Ctrl+C; this removes only the harness's tracked fixtures and control file. Avoid force-killing the harness or shutting down Docker before cleanup completes. Restart Vite without the test API override to use the normal API afterward.

### Cover sources and copyright reports

The public footer links to the cover policy at /copyright. Set the public VITE_COPYRIGHT_EMAIL build variable to a monitored reporting address. When it is unset, the page links to the existing feedback form and Google Books thumbnails stay disabled.

Existing catalog cover URLs are loaded from their source. A manually verified Google Books edition can provide a linked thumbnail on the book details page when the catalog has no image. Check the exact ISBN and provider display terms before adding an edition to the map in frontend/src/lib/bookCovers.js.

When a catalog cover URL points to Google Books, every place that shows the cover also shows Google's logo and a link to that edition, as Google requires. Render `CoverCredit` next to any new use of `Cover`. These catalog covers do not depend on VITE_COPYRIGHT_EMAIL.

Review incoming reports promptly and record the affected Bookish page, the decision and the response. To hide a cover, add the internal Bookish book ID to VITE_HIDDEN_COVER_BOOK_IDS and rebuild the frontend. The setting hides the image in Bookish while the report is reviewed. It does not remove the image from the provider.
