# WS1 baseline (recorded 2026-12-08, before any production change)

| Check | Command | Result |
| --- | --- | --- |
| Vendor pin vs MIGRATION.md inventory | `cd client && node test/verify-vendor.js` | 7/7 match (AngularJS 1.2.0-rc.3 + route, jQuery 1.8.2, ui-bootstrap-custom-0.1.0-SNAPSHOT, mongolab-resource, Bootstrap 2.1.1 LESS, angular-mocks 1.1.4 skew) |
| Karma/Jasmine unit suite (`client/test/unit/`) | `cd client && test/run-baseline.sh` | 133/133 SUCCESS, Chrome 156 headless |
| Server safety net (auth gates, XSRF, security routes, fixture replay, spot-check self-test) | `cd server && test/run-safety-net.sh` | 32/32 passed |

Environment: tests run on Node 0.10.48 with the repo's own `client/package.json` /
`server/package.json` devDependencies, installed with a modern npm pinned to historical
registry dates so transitive deps still load on Node 0.10:
`(cd server && npm install --before 2014-06-01 --no-package-lock --legacy-peer-deps)` and
`(cd client && npm install --before 2013-11-01 --no-package-lock --legacy-peer-deps)`. The server safety net also passes when the runner runs on
Node 24 and the app on Node 0.10 (`SAFETY_NET_SERVER_NODE=<node 0.10>`).

The angular-mocks 1.1.4 / AngularJS 1.2.0-rc.3 skew is intentional here: it is what
the green baseline ran with. WS5 must upgrade them together.
