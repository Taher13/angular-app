# Migration Plan & Contract (`Taher13/angular-app`)

## Context

`angular-app` is a SCRUM project management application built on:
- **Backend (`server/`)**: Node.js (`>= 0.8.4` / Travis `0.10`), Express `~3.0`, Passport `~0.1.12` (`passport-local`), `express-namespace`, and an HTTPS REST proxy (`server/lib/mongo-proxy.js`) targeting the legacy MongoLab REST API (`/api/1/databases/:db/collections/:collection`). Passwords in `users` are currently stored and compared in plaintext (`server/lib/mongo-strategy.js`).
- **Persistence**: MongoLab REST API (currently fronted by a stopgap gateway). Collections in the `ascrum` database: `users`, `projects`, `productbacklog`, `sprints`, `tasks`.
- **Frontend (`client/`)**: AngularJS `1.2.0-rc.3` SPA using `ngRoute`, `ui-bootstrap-custom-0.1.0-SNAPSHOT`, jQuery `1.8.2`, vendored `mongolabResource`, Bootstrap 2 LESS, Grunt `0.4`, and Karma `0.8` / Jasmine.

The migration moves persistence off the stopgap MongoLab REST gateway onto MongoDB Atlas, modernizes the server runtime and password storage, and upgrades the AngularJS client from `1.2` to `1.8` while preserving wire and behavioral parity.

---

## Stakeholder Decisions

| Area | Decision |
| --- | --- |
| **Database hosting** | Provision **MongoDB Atlas** in **Acme's AWS region** to keep latency low and satisfy data residency requirements. |
| **Password hashing & session continuity** | Hash all plaintext passwords with **`bcrypt`** during the data migration (WS4) and verify hashes in `MongoDBStrategy.prototype.verifyUser`. Keep `server/config.js` `server.cookieSecret` **unchanged** (`'angular-app'` or the deployed production value) so existing signed session cookies survive cutover without forcing mass logouts. |
| **Client vendor restoration** | Pin `client/vendor/` to the exact baseline versions before any AngularJS 1.8 upgrade. **Note on `bower.json`:** `bower.json` does **not** exist in the working copy of this repository. Any vendor assets not already present or needing canonical version verification must be recovered from upstream `angular-app/angular-app` or a deployed `client/dist/` bundle. |

### Verified Working-Copy Vendor Inventory

Checked against the repository working copy (no `bower.json` present):

| File | Observed Version / Source |
| --- | --- |
| `client/vendor/angular/angular.js` | AngularJS `v1.2.0-rc.3` |
| `client/vendor/angular/angular-route.js` | AngularJS `v1.2.0-rc.3` |
| `client/vendor/jquery/jquery.js` | jQuery `v1.8.2` |
| `client/vendor/angular-ui/bootstrap/ui-bootstrap-custom-0.1.0-SNAPSHOT.js` | Angular UI Bootstrap `0.1.0-SNAPSHOT` (custom dialog/transition build) |
| `client/vendor/mongolab/mongolab-resource.js` | Vendored `mongolabResource` factory |
| `client/vendor/bootstrap/*.less` | Twitter Bootstrap 2 LESS sources |
| `client/test/vendor/angular/angular-mocks.js` | AngularJS `v1.1.4` *(version skew vs `1.2.0-rc.3` runtime; verify under Karma baseline)* |

---

## Invariants (Must Not Change Across Migration)

1. **HTTP API & Extended JSON (`$oid`) Contract**
   - Base path: `/databases/:db/collections/:collection` and `/databases/:db/collections/:collection/:id` (default `db = ascrum`).
   - Collections: `users`, `projects`, `productbacklog`, `sprints`, `tasks`.
   - Document primary keys are serialized in MongoLab Extended JSON format: `{ "_id": { "$oid": "<24-hex-id>" } }`.
   - Query parameter `q` accepts JSON-encoded MongoDB filter objects, including `{ "_id": { "$in": [ { "$oid": "..." } ] } }` (`Resource.getByIds`).
   - **Not-found quirk**: `client/vendor/mongolab/mongolab-resource.js` explicitly checks `response.data === " null "` (HTTP `200`) to reject with `{ code: 'resource.notfound', collection }`. Candidates must preserve this response shape or coordinate changes only when client + server are updated together.
   - `PUT /databases/:db/collections/:collection/:id` receives the document body with `_id` omitted/stripped (`angular.extend({}, this, {_id: undefined})`) and returns the updated document with `_id.$oid`.
2. **JSON Hijacking Prefix (`protectJSON`)**
   - All `application/json` responses from the Express server are prefixed with `)]}',\n` (`server/lib/protectJSON.js`), which AngularJS `$http` strips automatically.
3. **XSRF Protection (`server/lib/xsrf.js`)**
   - Every response sets cookie `XSRF-TOKEN` from `req.session._csrf`.
   - Non-read-only methods (anything other than `GET`, `HEAD`, `OPTIONS`) require header `X-XSRF-TOKEN` matching the session token, returning `403` otherwise.
4. **Auth & Authorization Gates (`server/server.js` & `server/lib/security.js`)**
   - `GET /databases/:db/collections/:collection*`: allowed without authentication.
   - Non-`GET` (`POST`, `PUT`, `DELETE`, etc.) on any collection: requires authenticated session (`security.authenticationRequired`); unauthenticated requests return `401` with `{ user: null }`.
   - Non-`GET` on `users` or `projects`: additionally requires `req.user.admin === true` (`security.adminRequired`); authenticated non-admins return `401` with `{ user: { id, email, firstName, lastName, admin } }`.
   - Security routes:
     - `POST /login` → `200` `{ user: { id, email, firstName, lastName, admin } }` on success or `{ user: null }` on invalid credentials.
     - `POST /logout` → `204`.
     - `GET /current-user` → `200` `{ user: ... | null }`.
     - `GET /authenticated-user` → `200` if authenticated, `401` otherwise.
     - `GET /admin-user` → `200` if admin, `401` otherwise.
   - **Session survival**: Passport serializes `user._id.$oid` into the cookie session signed with `config.server.cookieSecret`. Keeping `cookieSecret` and the serialized ID format unchanged preserves active sessions across cutover.
5. **SPA Routing & Static Assets**
   - `/static/*` serves `client/dist/` (returning `404` for missing static files).
   - `/*` falls back to `client/dist/index.html` to support AngularJS HTML5 mode.

---

## Safety-Net Test Plan

Built before any production code changes (PR 2):

1. **Gateway Fixture Capture & Replay (`server/test/fixtures/`)**
   - **Capture script**: Reads stopgap gateway URL and API key from environment variables and records request/response pairs for all 5 collections (`users`, `projects`, `productbacklog`, `sprints`, `tasks`) across every verb and query-param combination emitted by `client/src/common/resources/*` and `mongolab-resource.js`:
     - `GET` collection all (`?q={}`)
     - `GET` filtered queries (`{email}`, `{projectId}`, `{sprintId}`, `{productBacklogItem}`, `{userId}`, `{_id: {$in: [{$oid: ...}]}}`)
     - `GET` by ID (found and not-found)
     - `POST` create, `PUT` update (without `_id`), `DELETE` remove
   - **Replay harness**: Replays recorded fixtures against any candidate backend implementation and asserts HTTP status code, JSON body structure, and `$oid` Extended JSON shape.
2. **Auth-Gate Contract Tests (`server/test/`)**
   - Encodes the middleware rules from `server/server.js`:
     - Unauthenticated `GET` to all collections succeeds.
     - Unauthenticated `POST`/`PUT`/`DELETE` to any collection returns `401` `{ user: null }`.
     - Authenticated non-admin `POST`/`PUT`/`DELETE` to `productbacklog`, `sprints`, `tasks` succeeds.
     - Authenticated non-admin `POST`/`PUT`/`DELETE` to `users` or `projects` returns `401` with filtered user payload.
     - Authenticated admin `POST`/`PUT`/`DELETE` to `users` and `projects` succeeds.
3. **Data Migration Spot-Check (`server/scripts/spot-check.js`)**
   - Written now; executed after WS4 data migration.
   - Compares ~20 sampled projects field-by-field between the stopgap gateway and MongoDB Atlas, following relational links (`task → sprint → project`, plus `productbacklog → project` and project user references), and checks per-collection document counts and canonical checksums.
4. **Client Unit Baseline (`client/test/unit/`)**
   - Pin/verify `client/vendor/` and run the existing Karma/Jasmine unit test suite on AngularJS `1.2.0-rc.3` until green, recording the baseline before the AngularJS `1.8` upgrade.

---

## Workstreams (WS1–WS5)

| Workstream | Scope | Exit Criteria |
| --- | --- | --- |
| **WS1 — Safety Net & Baseline** | `MIGRATION.md` (PR 1); fixture capture/replay, auth-gate contract tests, `spot-check.js`, and green Karma AngularJS 1.2 baseline (PR 2). | All safety-net tests pass against baseline; zero production code modified. |
| **WS2 — Server Runtime & Auth Modernization** | Upgrade Node.js / Express / Passport dependencies; implement `bcrypt` password verification in `mongo-strategy.js` (supporting migration cutover) while keeping `cookieSecret`, XSRF, `protectJSON`, and auth-gate contracts intact. | Auth-gate contract tests and server unit tests pass; existing session cookies remain valid. |
| **WS3 — MongoDB Atlas Data Access Layer** | Replace `mongo-proxy.js` and `mongo-strategy.js` REST calls to the stopgap gateway with the official MongoDB Node.js driver targeting Atlas (Acme AWS region), preserving `/databases/:db/collections/:collection*` Extended JSON (`$oid`) wire parity. | Fixture replay harness passes 100% against the Atlas-backed server; no client changes required for wire parity. |
| **WS4 — Data Migration & Cutover** | Export collections from the stopgap gateway source, hash `users.password` with `bcrypt`, import into MongoDB Atlas (Acme AWS region), and run `server/scripts/spot-check.js` comparing gateway vs Atlas. | `spot-check.js` reports 0 field diffs across ~20 sampled projects (including task → sprint → project links), matching counts and checksums (excluding expected password hash transform). |
| **WS5 — Client Upgrade (AngularJS 1.2 → 1.8)** | Upgrade AngularJS, `angular-route`, `angular-mocks`, and compatible UI Bootstrap/jQuery/build tooling to AngularJS `1.8.x`; address breaking changes (`$http` `.success`/`.error`, `$httpProvider.responseInterceptors` → `interceptors`, `$locationProvider.hashPrefix`, `ngRoute`, etc.). | All `client/test/unit/` Karma specs green on AngularJS `1.8.x`; client build succeeds; E2E smoke flows pass against Atlas-backed server. |

---

## Risks & Mitigations

| Risk | Impact | Mitigation |
| --- | --- | --- |
| **Missing `bower.json` / vendor version drift** | Rebuilding or upgrading client vendor assets without exact baseline versions could introduce silent regressions. | Vendor files already in `client/vendor/` are inventoried above; recover any missing artifacts from upstream `angular-app/angular-app` or deployed `client/dist/` and lock versions before WS5. |
| **`angular-mocks.js` (`1.1.4`) vs `angular.js` (`1.2.0-rc.3`) skew** | Baseline Karma specs may fail or mask behavior due to mismatched mock library. | Verify Karma baseline in WS1; keep test-only changes isolated from production code. |
| **`$oid` Extended JSON & `" null "` not-found quirk** | Official MongoDB driver returns native `ObjectId` and `null` rather than `{ $oid }` and `" null "`, breaking `mongolab-resource.js` (`$id()`, `getByIds`, not-found rejection). | Enforce Extended JSON serialization/deserialization and not-found handling via the WS1 fixture replay harness. |
| **Session invalidation on cutover** | Changing `cookieSecret`, cookie name, or Passport `serializeUser` format (`user._id.$oid`) logs out all active users. | Keep `cookieSecret` and serialized ID contract unchanged; verify session survival in WS2 integration tests. |
| **Plaintext → `bcrypt` password migration** | Double-hashing or missed user records locks users out; `spot-check.js` will flag password field diffs if not accounted for. | Make password hashing idempotent (skip already-hashed `$2a$`/`$2b$` values) and handle password field comparison explicitly in `spot-check.js`. |
| **AngularJS `1.2` → `1.8` breaking APIs** | `client/src/common/security/interceptor.js` uses `$httpProvider.responseInterceptors` (removed in 1.3); `ui-bootstrap` `0.1.0-SNAPSHOT` uses `$dialog` (replaced by `$modal`/`$uibModal`). | Keep WS5 isolated after WS1–WS4; rely on Karma unit suite and E2E verification. |

---

## Out of Scope

- Rewriting the frontend to modern Angular, React, or Vue (client stays on AngularJS `1.8.x`).
- Redesigning the SCRUM domain model, database schema, or REST URL structure (`/databases/:db/collections/:collection*`).
- Adding new product features, RBAC roles beyond `authenticated` / `admin`, or multi-tenancy.
- Replacing cookie-based Passport sessions with OAuth2/OIDC/JWT.
- Fixing pre-existing application bugs (e.g. `Projects.forUser` returning all projects, or `GET` collections being unauthenticated) unless explicitly approved as a separate scope change.
