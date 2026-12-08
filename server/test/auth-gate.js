// Auth-gate, security-route and XSRF contract tests (MIGRATION.md "Auth & Authorization
// Gates" / "XSRF Protection"). Black-box over HTTP against the unmodified server/server.js
// backed by the local MongoLab emulator, or against SAFETY_NET_TARGET_URL when set
// (that target must be seeded with test/fixtures/seed.json users).
//
//   node test/support/run-contract.js test/auth-gate.js     (any Node)
//   grunt nodeunit                                            (Node 0.10 baseline)

var createClient = require('./support/http-client');
var shared = require('./support/shared-stack')('auth-gate');

var DB = '/databases/ascrum/collections/';
var COLLECTIONS = ['users', 'projects', 'productbacklog', 'sprints', 'tasks'];
var OPEN_COLLECTIONS = ['productbacklog', 'sprints', 'tasks'];
var ADMIN_COLLECTIONS = ['users', 'projects'];
var EXISTING = {
  users: '525400000000000000000004',
  projects: '5254000000000000000000a3',
  productbacklog: '5254000000000000000000b4',
  sprints: '5254000000000000000000c2',
  tasks: '5254000000000000000000d3'
};
var ADMIN = { email: 'admin@abc.com', password: 'changeme' };
var NON_ADMIN = { email: 'jo@bloggs.com', password: 'jo-password' };
var ADMIN_USER = { id: '525400000000000000000001', email: 'admin@abc.com', firstName: 'Admin', lastName: 'User', admin: true };
var NON_ADMIN_USER = { id: '525400000000000000000002', email: 'jo@bloggs.com', firstName: 'Jo', lastName: 'Bloggs', admin: false };
var OID_RE = /^[0-9a-f]{24}$/;

function newDoc(coll) {
  var docs = {
    users: { email: 'ws1-gate@example.invalid', password: 'x', firstName: 'Gate', lastName: 'Test', admin: false },
    projects: { name: 'WS1 gate project', desc: 'auth-gate', productOwner: '525400000000000000000002', teamMembers: [] },
    productbacklog: { projectId: '5254000000000000000000a1', name: 'WS1 gate item', priority: 9, estimation: 1 },
    sprints: { projectId: '5254000000000000000000a1', name: 'WS1 gate sprint', capacity: 1, sprintBacklog: [] },
    tasks: { projectId: '5254000000000000000000a1', sprintId: '5254000000000000000000c1', name: 'WS1 gate task', estimation: 1, remaining: 1, state: 'TODO' }
  };
  return docs[coll];
}

// A client that has been issued its XSRF-TOKEN cookie (any GET does that).
function anonymous(cb) {
  shared.get(function(err, stack) {
    if (err) { return cb(err); }
    var client = createClient(stack.targetUrl);
    client.get('/current-user', function(err) { cb(err, client); });
  });
}

function loggedIn(creds, cb) {
  anonymous(function(err, client) {
    if (err) { return cb(err); }
    client.post('/login', { body: creds }, function(err, res) {
      if (err) { return cb(err); }
      if (res.status !== 200 || !res.json || !res.json.user) {
        return cb(new Error('login failed for ' + creds.email + ': ' + res.status + ' ' + res.text));
      }
      cb(null, client);
    });
  });
}

function expectJson(test, res, status, body, label) {
  test.equal(res.status, status, label + ': status');
  test.ok(res.prefixed, label + ': protectJSON prefix');
  test.deepEqual(res.json, body, label + ': body');
}

// POST -> PUT (no _id) -> DELETE on a fresh document; each must succeed.
function writeCycle(test, client, coll, cb) {
  client.post(DB + coll, { body: newDoc(coll) }, function(err, res) {
    test.ifError(err);
    test.equal(res.status, 200, coll + ' POST status');
    test.ok(res.json && res.json._id && OID_RE.test(res.json._id.$oid), coll + ' POST returns _id.$oid');
    var id = res.json && res.json._id && res.json._id.$oid;
    var update = newDoc(coll);
    update.name = 'updated';
    client.put(DB + coll + '/' + id, { body: update }, function(err, res) {
      test.ifError(err);
      test.equal(res.status, 200, coll + ' PUT status');
      test.ok(res.json && res.json._id && res.json._id.$oid === id, coll + ' PUT keeps _id.$oid');
      test.equal(res.json && res.json.name, 'updated', coll + ' PUT applied');
      client.del(DB + coll + '/' + id, function(err, res) {
        test.ifError(err);
        test.equal(res.status, 200, coll + ' DELETE status');
        test.ok(res.json && res.json._id && res.json._id.$oid === id, coll + ' DELETE returns removed doc');
        cb();
      });
    });
  });
}

// POST, PUT and DELETE against an existing document must all be rejected the same way.
function rejectedWrites(test, client, coll, status, body, cb) {
  var calls = [
    ['POST', DB + coll, newDoc(coll)],
    ['PUT', DB + coll + '/' + EXISTING[coll], newDoc(coll)],
    ['DELETE', DB + coll + '/' + EXISTING[coll], undefined]
  ];
  var i = 0;
  (function next() {
    if (i >= calls.length) { return cb(); }
    var c = calls[i++];
    client.request(c[0], c[1], { body: c[2] }, function(err, res) {
      test.ifError(err);
      expectJson(test, res, status, body, c[0] + ' ' + coll);
      next();
    });
  }());
}

function eachSeries(items, fn, cb) {
  var i = 0;
  (function next() {
    if (i >= items.length) { return cb(); }
    fn(items[i++], next);
  }());
}

function confirmUnchanged(test, coll, cb) {
  anonymous(function(err, client) {
    client.get(DB + coll + '/' + EXISTING[coll], function(err, res) {
      test.equal(res.status, 200);
      test.ok(res.json && res.json._id && res.json._id.$oid === EXISTING[coll], coll + ' document survived rejected DELETE');
      cb();
    });
  });
}

module.exports = {
  'unauthenticated': {
    'GET on every collection succeeds (list, query, by id)': function(test) {
      anonymous(function(err, client) {
        test.ifError(err);
        eachSeries(COLLECTIONS, function(coll, next) {
          client.get(DB + coll + '?q=%7B%7D', function(err, res) {
            test.equal(res.status, 200, coll + ' list');
            test.ok(res.prefixed, coll + ' list prefixed');
            test.ok(Array.isArray(res.json) && res.json.length > 0, coll + ' list non-empty');
            client.get(DB + coll + '/' + EXISTING[coll], function(err, res) {
              test.equal(res.status, 200, coll + ' by id');
              test.equal(res.json && res.json._id && res.json._id.$oid, EXISTING[coll], coll + ' by id');
              next();
            });
          });
        }, test.done);
      });
    },
    'POST/PUT/DELETE on every collection -> 401 { user: null }': function(test) {
      anonymous(function(err, client) {
        test.ifError(err);
        eachSeries(COLLECTIONS, function(coll, next) {
          rejectedWrites(test, client, coll, 401, { user: null }, function() { confirmUnchanged(test, coll, next); });
        }, test.done);
      });
    }
  },

  'authenticated non-admin': {
    'POST/PUT/DELETE on productbacklog, sprints, tasks succeed': function(test) {
      loggedIn(NON_ADMIN, function(err, client) {
        test.ifError(err);
        eachSeries(OPEN_COLLECTIONS, function(coll, next) { writeCycle(test, client, coll, next); }, test.done);
      });
    },
    'POST/PUT/DELETE on users, projects -> 401 with filtered user payload': function(test) {
      loggedIn(NON_ADMIN, function(err, client) {
        test.ifError(err);
        eachSeries(ADMIN_COLLECTIONS, function(coll, next) {
          rejectedWrites(test, client, coll, 401, { user: NON_ADMIN_USER }, function() { confirmUnchanged(test, coll, next); });
        }, test.done);
      });
    }
  },

  'authenticated admin': {
    'POST/PUT/DELETE on users, projects (and open collections) succeed': function(test) {
      loggedIn(ADMIN, function(err, client) {
        test.ifError(err);
        eachSeries(COLLECTIONS, function(coll, next) { writeCycle(test, client, coll, next); }, test.done);
      });
    }
  },

  'security routes': {
    'POST /login valid credentials -> 200 { user: filtered }': function(test) {
      anonymous(function(err, client) {
        client.post('/login', { body: NON_ADMIN }, function(err, res) {
          test.ifError(err);
          expectJson(test, res, 200, { user: NON_ADMIN_USER }, 'login');
          test.ok(res.setCookies.some(function(c) { return (/^XSRF-TOKEN=/).test(c); }), 'login response sets XSRF-TOKEN');
          test.done();
        });
      });
    },
    'POST /login admin -> 200 { user: { admin: true } }': function(test) {
      anonymous(function(err, client) {
        client.post('/login', { body: ADMIN }, function(err, res) {
          expectJson(test, res, 200, { user: ADMIN_USER }, 'admin login');
          test.done();
        });
      });
    },
    'POST /login wrong password -> 200 { user: null }': function(test) {
      anonymous(function(err, client) {
        client.post('/login', { body: { email: NON_ADMIN.email, password: 'wrong' } }, function(err, res) {
          expectJson(test, res, 200, { user: null }, 'bad password');
          client.get('/current-user', function(err, res) {
            expectJson(test, res, 200, { user: null }, 'still anonymous');
            test.done();
          });
        });
      });
    },
    'POST /login unknown email -> 200 { user: null }': function(test) {
      anonymous(function(err, client) {
        client.post('/login', { body: { email: 'nobody@example.invalid', password: 'x' } }, function(err, res) {
          expectJson(test, res, 200, { user: null }, 'unknown user');
          test.done();
        });
      });
    },
    'GET /current-user, /authenticated-user, /admin-user when anonymous': function(test) {
      anonymous(function(err, client) {
        client.get('/current-user', function(err, res) {
          expectJson(test, res, 200, { user: null }, '/current-user');
          client.get('/authenticated-user', function(err, res) {
            expectJson(test, res, 401, { user: null }, '/authenticated-user');
            client.get('/admin-user', function(err, res) {
              expectJson(test, res, 401, { user: null }, '/admin-user');
              test.done();
            });
          });
        });
      });
    },
    'GET /current-user, /authenticated-user, /admin-user as non-admin': function(test) {
      loggedIn(NON_ADMIN, function(err, client) {
        test.ifError(err);
        client.get('/current-user', function(err, res) {
          expectJson(test, res, 200, { user: NON_ADMIN_USER }, '/current-user');
          client.get('/authenticated-user', function(err, res) {
            expectJson(test, res, 200, { user: NON_ADMIN_USER }, '/authenticated-user');
            client.get('/admin-user', function(err, res) {
              expectJson(test, res, 401, { user: NON_ADMIN_USER }, '/admin-user');
              test.done();
            });
          });
        });
      });
    },
    'GET /current-user, /authenticated-user, /admin-user as admin': function(test) {
      loggedIn(ADMIN, function(err, client) {
        test.ifError(err);
        client.get('/current-user', function(err, res) {
          expectJson(test, res, 200, { user: ADMIN_USER }, '/current-user');
          client.get('/authenticated-user', function(err, res) {
            expectJson(test, res, 200, { user: ADMIN_USER }, '/authenticated-user');
            client.get('/admin-user', function(err, res) {
              expectJson(test, res, 200, { user: ADMIN_USER }, '/admin-user');
              test.done();
            });
          });
        });
      });
    },
    'POST /logout -> 204 and the session is anonymous again': function(test) {
      loggedIn(NON_ADMIN, function(err, client) {
        test.ifError(err);
        client.post('/logout', function(err, res) {
          test.equal(res.status, 204, 'logout status');
          test.equal(res.text, '', 'logout has no body');
          client.get('/current-user', function(err, res) {
            expectJson(test, res, 200, { user: null }, 'after logout');
            client.post(DB + 'tasks', { body: newDoc('tasks') }, function(err, res) {
              expectJson(test, res, 401, { user: null }, 'write after logout');
              test.done();
            });
          });
        });
      });
    },
    'POST /logout when anonymous -> 204': function(test) {
      anonymous(function(err, client) {
        client.post('/logout', function(err, res) {
          test.equal(res.status, 204);
          test.done();
        });
      });
    },
    'session cookie survives a fresh client (cookie-session format)': function(test) {
      loggedIn(NON_ADMIN, function(err, client) {
        shared.get(function(err, stack) {
          var other = createClient(stack.targetUrl);
          other.setCookies(client.cookies());
          other.get('/current-user', function(err, res) {
            expectJson(test, res, 200, { user: NON_ADMIN_USER }, 'copied session cookie');
            test.done();
          });
        });
      });
    }
  },

  'xsrf': {
    'every response sets the XSRF-TOKEN cookie': function(test) {
      shared.get(function(err, stack) {
        var client = createClient(stack.targetUrl);
        client.get(DB + 'projects?q=%7B%7D', function(err, res) {
          test.ok(res.setCookies.some(function(c) { return (/^XSRF-TOKEN=[^;]+/).test(c); }), 'XSRF-TOKEN cookie');
          test.done();
        });
      });
    },
    'non-read methods without X-XSRF-TOKEN -> 403 (collections and /login, /logout)': function(test) {
      loggedIn(ADMIN, function(err, client) {
        test.ifError(err);
        var calls = [['POST', '/login', ADMIN], ['POST', '/logout']];
        COLLECTIONS.forEach(function(coll) {
          calls.push(['POST', DB + coll, newDoc(coll)], ['PUT', DB + coll + '/' + EXISTING[coll], newDoc(coll)], ['DELETE', DB + coll + '/' + EXISTING[coll]]);
        });
        eachSeries(calls, function(c, next) {
          client.request(c[0], c[1], { body: c[2], xsrf: false }, function(err, res) {
            test.equal(res.status, 403, c[0] + ' ' + c[1] + ' without token');
            next();
          });
        }, function() {
          client.get('/current-user', function(err, res) {
            expectJson(test, res, 200, { user: ADMIN_USER }, 'session intact after 403s');
            eachSeries(COLLECTIONS, function(coll, next) { confirmUnchanged(test, coll, next); }, test.done);
          });
        });
      });
    },
    'non-read methods with a mismatched X-XSRF-TOKEN -> 403': function(test) {
      loggedIn(ADMIN, function(err, client) {
        eachSeries([['POST', DB + 'tasks', newDoc('tasks')], ['PUT', DB + 'users/' + EXISTING.users, newDoc('users')], ['DELETE', DB + 'projects/' + EXISTING.projects], ['POST', '/logout']], function(c, next) {
          client.request(c[0], c[1], { body: c[2], headers: { 'X-XSRF-TOKEN': 'not-the-session-token' } }, function(err, res) {
            test.equal(res.status, 403, c[0] + ' ' + c[1] + ' with wrong token');
            next();
          });
        }, test.done);
      });
    },
    'token from another session is rejected -> 403': function(test) {
      anonymous(function(err, a) {
        anonymous(function(err, b) {
          a.post('/login', { body: NON_ADMIN, headers: { 'X-XSRF-TOKEN': b.xsrfToken() } }, function(err, res) {
            test.notEqual(a.xsrfToken(), b.xsrfToken(), 'distinct sessions get distinct tokens');
            test.equal(res.status, 403);
            test.done();
          });
        });
      });
    },
    'GET needs no token; HEAD is not XSRF-gated but hits the auth gate (quirk)': function(test) {
      shared.get(function(err, stack) {
        var client = createClient(stack.targetUrl);
        client.get(DB + 'tasks?q=%7B%7D', { xsrf: false }, function(err, res) {
          test.equal(res.status, 200, 'GET');
          client.request('HEAD', DB + 'tasks?q=%7B%7D', { xsrf: false }, function(err, res) {
            // server.js gates every method !== 'GET', so an anonymous HEAD is 401, not 200.
            test.equal(res.status, 401, 'anonymous HEAD on a collection');
            test.done();
          });
        });
      });
    }
  },

  'teardown': function(test) {
    shared.stop(test.done);
  }
};
