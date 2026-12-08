'use strict';

/**
 * Auth-gate contract tests encoding the authorization matrix from server/server.js:
 *   - GET /databases/:db/collections/:collection* -> allowed unauthenticated
 *   - Non-GET (POST, PUT, DELETE) on any collection -> requires authenticated user (401 { user: null })
 *   - Non-GET on `users` or `projects` -> requires admin user (401 { user: <filtered> })
 *   - Security routes: /current-user (200), /authenticated-user (401/200), /admin-user (401/200)
 *
 * Modes:
 *   1. Default (offline): loads the real server/server.js and server/lib/security.js
 *      with lightweight Express/Passport/HTTP shims and drives every registered
 *      middleware chain directly (zero npm dependencies required).
 *   2. Live HTTP mode (when SERVER_URL is set): exercises the same matrix over HTTP
 *      against a running candidate server (used in WS2/WS3/WS4).
 *      Optional env vars for live mode:
 *        SERVER_URL, ADMIN_EMAIL, ADMIN_PASSWORD, USER_EMAIL, USER_PASSWORD, DB_NAME
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const path = require('path');
const http = require('http');
const https = require('https');
const { URL } = require('url');

const COLLECTIONS = ['users', 'projects', 'productbacklog', 'sprints', 'tasks'];
const WRITE_METHODS = ['POST', 'PUT', 'DELETE'];
const ADMIN_COLLECTIONS = new Set(['users', 'projects']);

const NON_ADMIN_USER = {
  _id: { $oid: '507f1f77bcf86cd799439021' },
  email: 'dev@acme.test',
  firstName: 'Dev',
  lastName: 'User',
  password: 'secret-password',
  admin: false
};

const ADMIN_USER = {
  _id: { $oid: '507f1f77bcf86cd799439022' },
  email: 'admin@acme.test',
  firstName: 'Admin',
  lastName: 'User',
  password: 'admin-password',
  admin: true
};

/**
 * Load the real server/server.js and capture the middleware chains it registers
 * on /databases/:db/collections/:collection* and security routes, without binding
 * real sockets or requiring legacy Express 3 node_modules.
 */
function loadRealServerGates() {
  const namespaces = {};
  const routes = { GET: {}, POST: {} };
  const proxyCalls = [];

  const mockApp = {
    use: () => {},
    namespace(nsPath, fn) {
      const chain = [];
      const prevAll = mockApp.all;
      mockApp.all = (subPath, handler) => {
        if (subPath === '/') {
          chain.push(handler);
        }
      };
      try {
        fn();
      } finally {
        mockApp.all = prevAll;
      }
      namespaces[nsPath] = chain;
    },
    all: () => {},
    get(routePath, handler) {
      routes.GET[routePath] = handler;
    },
    post(routePath, handler) {
      routes.POST[routePath] = handler;
    }
  };

  const mockExpress = () => mockApp;
  mockExpress.logger = () => () => {};
  mockExpress.bodyParser = () => () => {};
  mockExpress.cookieParser = () => () => {};
  mockExpress.cookieSession = () => () => {};
  mockExpress.errorHandler = () => () => {};
  mockExpress.favicon = () => () => {};
  mockExpress.compress = () => () => {};
  mockExpress.static = () => () => {};

  const mockPassport = {
    use: () => {},
    initialize: () => () => {},
    session: () => () => {},
    serializeUser: () => {},
    deserializeUser: () => {},
    authenticate: () => () => {}
  };

  function MockLocalStrategy() {}

  const mockMongoProxyFactory = () => {
    return function stubProxy(req, res) {
      proxyCalls.push({ method: req.method, collection: req.params.collection });
      res.json(200, { proxied: true, collection: req.params.collection, method: req.method });
    };
  };

  const serverPath = path.resolve(__dirname, '../server.js');
  const securityPath = path.resolve(__dirname, '../lib/security.js');
  const mongoProxyPath = path.resolve(__dirname, '../lib/mongo-proxy.js');
  const mongoStrategyPath = path.resolve(__dirname, '../lib/mongo-strategy.js');

  // Clear cached modules so server.js executes cleanly
  for (const modPath of [serverPath, securityPath, mongoStrategyPath]) {
    delete require.cache[modPath];
  }

  const origLoad = Module._load;
  const origHttpCreateServer = http.createServer;
  const origHttpsCreateServer = https.createServer;

  const noopServer = { listen: () => {} };
  http.createServer = () => noopServer;
  https.createServer = () => noopServer;

  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'express') return mockExpress;
    if (request === 'express-namespace') return {};
    if (request === 'passport') return mockPassport;
    if (request === 'passport-local') return { Strategy: MockLocalStrategy };
    if (request === 'request') return {};
    if (request === 'open') return () => {};
    if (parent && parent.filename === serverPath && request === './lib/mongo-proxy') {
      return mockMongoProxyFactory;
    }
    return origLoad.apply(this, arguments);
  };

  const origLog = console.log;
  console.log = () => {};
  try {
    require(serverPath);
  } finally {
    console.log = origLog;
    Module._load = origLoad;
    http.createServer = origHttpCreateServer;
    https.createServer = origHttpsCreateServer;
  }

  const dbChain = namespaces['/databases/:db/collections/:collection*'];
  assert.ok(
    Array.isArray(dbChain) && dbChain.length >= 3,
    'Expected /databases/:db/collections/:collection* middleware chain in server/server.js'
  );

  function runChain(chain, req) {
    return new Promise((resolve, reject) => {
      let idx = 0;
      let finished = false;
      const res = {
        statusCode: 200,
        body: undefined,
        json(statusOrBody, maybeBody) {
          if (typeof statusOrBody === 'number') {
            this.statusCode = statusOrBody;
            this.body = maybeBody;
          } else {
            this.body = statusOrBody;
          }
          if (!finished) {
            finished = true;
            resolve({ status: this.statusCode, body: this.body });
          }
        },
        send(statusOrBody) {
          if (typeof statusOrBody === 'number') {
            this.statusCode = statusOrBody;
          } else {
            this.body = statusOrBody;
          }
          if (!finished) {
            finished = true;
            resolve({ status: this.statusCode, body: this.body });
          }
        },
        end() {}
      };

      function next(err) {
        if (err) return reject(err);
        if (finished) return;
        const fn = chain[idx++];
        if (!fn) {
          finished = true;
          return resolve({ status: res.statusCode, body: res.body });
        }
        try {
          fn(req, res, next);
        } catch (e) {
          reject(e);
        }
      }

      const prevLog = console.log;
      console.log = () => {};
      try {
        next();
      } finally {
        console.log = prevLog;
      }
    });
  }

  return {
    dbChain,
    routes,
    proxyCalls,
    invokeDb(method, collection, user) {
      const req = {
        method,
        params: { db: 'ascrum', collection },
        user: user || null,
        isAuthenticated: () => Boolean(user)
      };
      return runChain(dbChain, req);
    },
    invokeRoute(method, routePath, user) {
      const handler = routes[method][routePath];
      assert.ok(handler, `Expected route ${method} ${routePath}`);
      const req = {
        method,
        user: user || null,
        isAuthenticated: () => Boolean(user)
      };
      return runChain([handler], req);
    }
  };
}

function assertFilteredUser(payload, expectedUser) {
  assert.ok(payload && typeof payload === 'object', 'Expected JSON object response');
  if (!expectedUser) {
    assert.deepStrictEqual(payload, { user: null });
    return;
  }
  assert.deepStrictEqual(payload, {
    user: {
      id: expectedUser._id.$oid,
      email: expectedUser.email,
      firstName: expectedUser.firstName,
      lastName: expectedUser.lastName,
      admin: expectedUser.admin
    }
  });
  assert.strictEqual(
    Object.prototype.hasOwnProperty.call(payload.user, 'password'),
    false,
    'Filtered user response must never expose password'
  );
}

// --- Offline contract tests against the real server/server.js & server/lib/security.js ---

test('server/server.js auth gates: GET is allowed unauthenticated on all collections', async () => {
  const harness = loadRealServerGates();
  for (const collection of COLLECTIONS) {
    const res = await harness.invokeDb('GET', collection, null);
    assert.strictEqual(res.status, 200, `GET ${collection} should be allowed unauthenticated`);
    assert.strictEqual(res.body.proxied, true);
  }
});

test('server/server.js auth gates: non-GET requires authentication on all collections', async () => {
  const harness = loadRealServerGates();
  for (const collection of COLLECTIONS) {
    for (const method of WRITE_METHODS) {
      const res = await harness.invokeDb(method, collection, null);
      assert.strictEqual(
        res.status,
        401,
        `Unauthenticated ${method} ${collection} must return 401`
      );
      assertFilteredUser(res.body, null);
    }
  }
  assert.strictEqual(harness.proxyCalls.length, 0, 'Unauthenticated writes must never reach proxy');
});

test('server/server.js auth gates: authenticated non-admin can write non-admin collections but is blocked on users and projects', async () => {
  const harness = loadRealServerGates();
  for (const collection of COLLECTIONS) {
    for (const method of WRITE_METHODS) {
      const res = await harness.invokeDb(method, collection, NON_ADMIN_USER);
      if (ADMIN_COLLECTIONS.has(collection)) {
        assert.strictEqual(
          res.status,
          401,
          `Non-admin ${method} ${collection} must return 401`
        );
        assertFilteredUser(res.body, NON_ADMIN_USER);
      } else {
        assert.strictEqual(
          res.status,
          200,
          `Authenticated non-admin ${method} ${collection} should be allowed`
        );
        assert.strictEqual(res.body.proxied, true);
      }
    }
  }
});

test('server/server.js auth gates: authenticated admin can write all collections including users and projects', async () => {
  const harness = loadRealServerGates();
  for (const collection of COLLECTIONS) {
    for (const method of WRITE_METHODS) {
      const res = await harness.invokeDb(method, collection, ADMIN_USER);
      assert.strictEqual(
        res.status,
        200,
        `Admin ${method} ${collection} should be allowed`
      );
      assert.strictEqual(res.body.proxied, true);
    }
  }
});

test('server/lib/routes/security.js routes enforce authenticationRequired and adminRequired', async () => {
  const harness = loadRealServerGates();

  // /current-user always returns 200 with filtered user or null
  const anonCurrent = await harness.invokeRoute('GET', '/current-user', null);
  assert.strictEqual(anonCurrent.status, 200);
  assertFilteredUser(anonCurrent.body, null);

  const userCurrent = await harness.invokeRoute('GET', '/current-user', NON_ADMIN_USER);
  assert.strictEqual(userCurrent.status, 200);
  assertFilteredUser(userCurrent.body, NON_ADMIN_USER);

  // /authenticated-user
  const anonAuth = await harness.invokeRoute('GET', '/authenticated-user', null);
  assert.strictEqual(anonAuth.status, 401);
  assertFilteredUser(anonAuth.body, null);

  const userAuth = await harness.invokeRoute('GET', '/authenticated-user', NON_ADMIN_USER);
  assert.strictEqual(userAuth.status, 200);
  assertFilteredUser(userAuth.body, NON_ADMIN_USER);

  // /admin-user
  const anonAdmin = await harness.invokeRoute('GET', '/admin-user', null);
  assert.strictEqual(anonAdmin.status, 401);
  assertFilteredUser(anonAdmin.body, null);

  const userAdmin = await harness.invokeRoute('GET', '/admin-user', NON_ADMIN_USER);
  assert.strictEqual(userAdmin.status, 401);
  assertFilteredUser(userAdmin.body, NON_ADMIN_USER);

  const adminAdmin = await harness.invokeRoute('GET', '/admin-user', ADMIN_USER);
  assert.strictEqual(adminAdmin.status, 200);
  assertFilteredUser(adminAdmin.body, ADMIN_USER);
});

// --- Optional Live HTTP black-box mode (enabled when SERVER_URL is set) ---

if (process.env.SERVER_URL) {
  const liveBase = process.env.SERVER_URL.replace(/\/+$/, '');
  const dbName = process.env.DB_NAME || 'ascrum';

  function liveReq(method, reqPath, opts) {
    return new Promise((resolve, reject) => {
      const fullUrl = new URL(`${liveBase}${reqPath}`);
      const transport = fullUrl.protocol === 'https:' ? https : http;
      const headers = Object.assign({}, (opts && opts.headers) || {});
      const payload = opts && opts.body ? JSON.stringify(opts.body) : null;
      if (payload) {
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = Buffer.byteLength(payload);
      }
      const req = transport.request(fullUrl, { method, headers }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          const cleaned = raw.startsWith(")]}',\n") ? raw.slice(6) : raw;
          let json = null;
          try { json = JSON.parse(cleaned); } catch (_) { /* ignore */ }
          resolve({ status: res.statusCode, headers: res.headers, raw, json });
        });
      });
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  function extractCookies(setCookieHeader) {
    const list = Array.isArray(setCookieHeader) ? setCookieHeader : setCookieHeader ? [setCookieHeader] : [];
    const jar = {};
    for (const entry of list) {
      const pair = entry.split(';')[0];
      const eq = pair.indexOf('=');
      if (eq > 0) {
        jar[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
      }
    }
    return jar;
  }

  test('live SERVER_URL: unauthenticated GET allowed, unauthenticated POST returns 401 (with XSRF)', async () => {
    const boot = await liveReq('GET', '/current-user');
    assert.strictEqual(boot.status, 200);
    const jar = extractCookies(boot.headers['set-cookie']);
    const cookieHeader = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
    const xsrf = jar['XSRF-TOKEN'];

    for (const collection of COLLECTIONS) {
      const getRes = await liveReq('GET', `/databases/${dbName}/collections/${collection}?q=%7B%7D`);
      assert.strictEqual(getRes.status, 200, `Live GET ${collection} should return 200`);

      const postRes = await liveReq('POST', `/databases/${dbName}/collections/${collection}`, {
        headers: { Cookie: cookieHeader, 'X-XSRF-TOKEN': xsrf },
        body: { _probe: true }
      });
      assert.strictEqual(postRes.status, 401, `Live unauthenticated POST ${collection} must return 401`);
    }
  });
}
