/*global process */
// Replays recorded gateway fixtures (test/fixtures/recorded/*.json) against a candidate backend.
//
//   --mode server  (default) candidate is the Express app: /databases/:db/collections/...,
//                  every JSON response must carry the protectJSON prefix )]}',\n , writes go
//                  through /login + XSRF as an admin (users/projects writes need admin).
//   --mode gateway candidate speaks the MongoLab REST API: <base>/databases/..., ?apiKey=...
//
// Per exchange it asserts: HTTP status, the " null " HTTP 200 not-found body, JSON body
// structure (key sets + value types, recursively), Extended JSON ids
// ({ "_id": { "$oid": "<24-hex>" } }), and that POST/PUT echo the request fields.
// --strict additionally requires deep-equal bodies (same dataset on both sides).
//
// CLI: node test/fixtures/replay.js --target http://localhost:3000 [--mode server|gateway]
//        [--api-key K] [--db ascrum] [--strict] [--email admin@abc.com --password changeme]
//      (env: REPLAY_TARGET, REPLAY_MODE, GATEWAY_API_KEY, REPLAY_DB, REPLAY_STRICT=1,
//            SAFETY_NET_ADMIN_EMAIL, SAFETY_NET_ADMIN_PASSWORD, FIXTURES_DIR)

var fs = require('fs');
var path = require('path');
var qs = require('querystring');
var createClient = require('../support/http-client');
var redactPasswords = require('./capture').redactPasswords;

var COLLECTIONS = ['users', 'projects', 'productbacklog', 'sprints', 'tasks'];
var OID_RE = /^[0-9a-f]{24}$/;

function isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function isOid(v) {
  return isObject(v) && Object.keys(v).length === 1 && typeof v.$oid === 'string';
}

function typeName(v) {
  if (v === null) { return 'null'; }
  if (Array.isArray(v)) { return 'array'; }
  return typeof v;
}

function signature(v) {
  if (Array.isArray(v)) {
    var seen = {};
    v.forEach(function(e) { seen[signature(e)] = true; });
    return '[' + Object.keys(seen).sort().join('|') + ']';
  }
  if (isOid(v)) { return '$oid'; }
  if (isObject(v)) {
    return '{' + Object.keys(v).sort().map(function(k) { return k + ':' + signature(v[k]); }).join(',') + '}';
  }
  return typeName(v);
}

function compareShape(expected, actual, p, errors) {
  if (signature(expected) === signature(actual)) { return; }
  if (Array.isArray(expected) && Array.isArray(actual)) {
    if ((expected.length === 0) !== (actual.length === 0)) {
      errors.push(p + ': expected ' + (expected.length ? 'non-empty' : 'empty') + ' array, got ' + (actual.length ? 'non-empty' : 'empty'));
      return;
    }
    var allowed = {};
    expected.forEach(function(e) { allowed[signature(e)] = true; });
    actual.forEach(function(a, i) {
      if (!allowed[signature(a)]) {
        compareShape(expected[Math.min(i, expected.length - 1)], a, p + '[' + i + ']', errors);
      }
    });
    return;
  }
  if (isObject(expected) && isObject(actual) && !isOid(expected) && !isOid(actual)) {
    Object.keys(expected).forEach(function(k) {
      if (!(k in actual)) {
        errors.push(p + '.' + k + ': missing');
      } else {
        compareShape(expected[k], actual[k], p + '.' + k, errors);
      }
    });
    Object.keys(actual).forEach(function(k) {
      if (!(k in expected)) { errors.push(p + '.' + k + ': unexpected field'); }
    });
    return;
  }
  errors.push(p + ': expected ' + (isOid(expected) ? '{$oid}' : typeName(expected)) + ', got ' + (isOid(actual) ? '{$oid}' : typeName(actual)) + ' (' + JSON.stringify(actual) + ')');
}

function checkOids(v, p, errors) {
  if (Array.isArray(v)) {
    v.forEach(function(e, i) { checkOids(e, p + '[' + i + ']', errors); });
    return;
  }
  if (!isObject(v)) { return; }
  if ('$oid' in v) {
    if (!isOid(v) || !OID_RE.test(v.$oid)) {
      errors.push(p + ': malformed Extended JSON id ' + JSON.stringify(v));
    }
    return;
  }
  Object.keys(v).forEach(function(k) {
    if (k === '_id' && !isOid(v[k])) {
      errors.push(p + '._id: expected { "$oid": "<24-hex>" }, got ' + JSON.stringify(v[k]));
    } else {
      checkOids(v[k], p + '.' + k, errors);
    }
  });
}

function stripIds(v) {
  if (Array.isArray(v)) { return v.map(stripIds); }
  if (!isObject(v)) { return v; }
  var out = {};
  Object.keys(v).forEach(function(k) { if (k !== '_id') { out[k] = stripIds(v[k]); } });
  return out;
}

function canonical(v) {
  if (Array.isArray(v)) { return '[' + v.map(canonical).join(',') + ']'; }
  if (isObject(v)) {
    return '{' + Object.keys(v).sort().map(function(k) { return JSON.stringify(k) + ':' + canonical(v[k]); }).join(',') + '}';
  }
  return JSON.stringify(v);
}

function loadFixtures(dir) {
  return COLLECTIONS.map(function(coll) {
    return JSON.parse(fs.readFileSync(path.join(dir, coll + '.json'), 'utf8'));
  });
}

function checkExchange(ex, res, mode, strict, refs) {
  var errors = [];
  var expected = ex.response;
  if (res.status !== expected.status) {
    errors.push('status: expected ' + expected.status + ', got ' + res.status);
  }
  if (mode === 'server' && /json/i.test(res.headers['content-type'] || '') && !res.prefixed) {
    errors.push('protectJSON: response is missing the )]}\',\\n prefix');
  }
  if (expected.nullQuirk) {
    if (!res.nullQuirk) {
      errors.push('not-found: expected raw body " null " (HTTP 200), got ' + JSON.stringify(res.text.slice(0, 80)));
    }
    return errors;
  }
  if (res.nullQuirk) {
    errors.push('body: got not-found " null " but fixture has a document');
    return errors;
  }
  if (expected.body === undefined) {
    if (res.text !== expected.bodyText) {
      errors.push('body: expected ' + JSON.stringify(expected.bodyText) + ', got ' + JSON.stringify(res.text));
    }
    return errors;
  }
  if (res.json === undefined) {
    errors.push('body: not JSON (' + (res.jsonError || res.headers['content-type']) + '): ' + JSON.stringify(res.text.slice(0, 80)));
    return errors;
  }
  compareShape(expected.body, res.json, 'body', errors);
  checkOids(res.json, 'body', errors);

  var req = ex.request;
  if ((req.method === 'POST' || req.method === 'PUT') && isObject(req.body)) {
    Object.keys(req.body).forEach(function(k) {
      if (canonical(req.body[k]) !== canonical(res.json[k])) {
        errors.push('body.' + k + ': expected echo of request value ' + JSON.stringify(req.body[k]) + ', got ' + JSON.stringify(res.json[k]));
      }
    });
  }
  if (req.id && req.id.$ref && res.json && res.json._id && res.json._id.$oid !== refs[req.id.$ref]) {
    errors.push('body._id: expected ' + refs[req.id.$ref] + ', got ' + JSON.stringify(res.json._id));
  }
  if (strict) {
    var usesCreated = (req.id && req.id.$ref) || req.method === 'POST';
    var actual = req.collection === 'users' ? redactPasswords(res.json) : res.json;
    var a = usesCreated ? stripIds(expected.body) : expected.body;
    var b = usesCreated ? stripIds(actual) : actual;
    if (canonical(a) !== canonical(b)) {
      errors.push('strict: body differs from fixture: expected ' + canonical(a).slice(0, 200) + ' got ' + canonical(b).slice(0, 200));
    }
  }
  return errors;
}

function replay(opts, cb) {
  var mode = opts.mode || 'server';
  var db = opts.db || 'ascrum';
  var log = opts.log || function() {};
  var fixtures = loadFixtures(opts.fixturesDir || path.join(__dirname, 'recorded'));
  var client = createClient(opts.target, { insecure: !!opts.insecure });
  var report = { mode: mode, target: opts.target, total: 0, passed: 0, failures: [] };

  function buildPath(ex, refs) {
    var req = ex.request;
    var id = req.id && req.id.$ref ? refs[req.id.$ref] : req.id;
    var query = {};
    if (mode === 'gateway') { query.apiKey = opts.apiKey; }
    Object.keys(req.query || {}).forEach(function(k) { query[k] = req.query[k]; });
    var q = qs.stringify(query);
    return '/databases/' + db + '/collections/' + req.collection + (id ? '/' + id : '') + (q ? '?' + q : '');
  }

  function runCollection(fixture, done) {
    var refs = {};
    var i = 0;
    (function next() {
      if (i >= fixture.exchanges.length) { return done(); }
      var ex = fixture.exchanges[i++];
      if (ex.request.id && ex.request.id.$ref && !refs[ex.request.id.$ref]) {
        report.total++;
        report.failures.push({ collection: fixture.collection, name: ex.name, errors: ['skipped: no id captured from the create step'] });
        return next();
      }
      client.request(ex.request.method, buildPath(ex, refs), { body: ex.request.body, xsrf: mode === 'server' }, function(err, res) {
        report.total++;
        var errors = err ? ['request failed: ' + err.message] : checkExchange(ex, res, mode, opts.strict, refs);
        if (!err && ex.request.method === 'POST' && res.json && res.json._id && res.json._id.$oid) {
          refs.created = res.json._id.$oid;
        }
        if (errors.length) {
          report.failures.push({ collection: fixture.collection, name: ex.name, errors: errors });
          log('  FAIL ' + fixture.collection + ' ' + ex.name + '\n    ' + errors.join('\n    '));
        } else {
          report.passed++;
          log('  ok   ' + fixture.collection + ' ' + ex.name);
        }
        next();
      });
    }());
  }

  function runAll() {
    var ci = 0;
    (function nextCollection() {
      if (ci >= fixtures.length) { return cb(null, report); }
      runCollection(fixtures[ci++], nextCollection);
    }());
  }

  if (mode !== 'server') { return runAll(); }
  client.get('/current-user', function(err) {
    if (err) { return cb(err); }
    client.post('/login', { body: { email: opts.email, password: opts.password } }, function(err, res) {
      if (err) { return cb(err); }
      if (res.status !== 200 || !res.json || !res.json.user || !res.json.user.admin) {
        return cb(new Error('Admin login failed for ' + opts.email + ': ' + res.status + ' ' + res.text));
      }
      runAll();
    });
  });
}

module.exports = replay;
Object.defineProperty(replay, 'compareShape', { value: compareShape });
Object.defineProperty(replay, 'checkOids', { value: checkOids });

if (require.main === module) {
  (function() {
    var args = process.argv.slice(2);
    var arg = function(name, envName, dflt) {
      var i = args.indexOf(name);
      if (i >= 0) { return args[i + 1]; }
      return process.env[envName] || dflt;
    };
    var opts = {
      target: arg('--target', 'REPLAY_TARGET'),
      mode: arg('--mode', 'REPLAY_MODE', 'server'),
      apiKey: arg('--api-key', 'GATEWAY_API_KEY'),
      db: arg('--db', 'REPLAY_DB', 'ascrum'),
      strict: args.indexOf('--strict') >= 0 || process.env.REPLAY_STRICT === '1',
      email: arg('--email', 'SAFETY_NET_ADMIN_EMAIL', 'admin@abc.com'),
      password: arg('--password', 'SAFETY_NET_ADMIN_PASSWORD', 'changeme'),
      fixturesDir: process.env.FIXTURES_DIR,
      insecure: process.env.GATEWAY_INSECURE === '1',
      log: console.log
    };
    if (!opts.target) {
      console.error('Usage: node test/fixtures/replay.js --target <base url> [--mode server|gateway] [--strict]');
      process.exit(2);
    }
    replay(opts, function(err, report) {
      if (err) {
        console.error(err.message);
        process.exit(1);
      }
      console.log('\n' + report.passed + '/' + report.total + ' exchanges match (' + report.mode + ' mode, ' + report.target + ')');
      process.exit(report.failures.length ? 1 : 0);
    });
  }());
}
