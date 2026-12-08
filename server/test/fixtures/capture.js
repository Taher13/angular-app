/*global process */
// Records gateway request/response pairs for every verb/query emitted by
// client/src/common/resources/* and client/vendor/mongolab/mongolab-resource.js.
//
// Real gateway:  GATEWAY_URL=https://<gateway>/api/1 GATEWAY_API_KEY=<key> node test/fixtures/capture.js
// Local emulator (seed.json):                                            node test/fixtures/capture.js --emulator
// Options/env: GATEWAY_DB (default ascrum), FIXTURES_OUT (default test/fixtures/recorded),
//              GATEWAY_INSECURE=1 to skip TLS verification.
// The write scenarios create one temporary document per collection and delete it again.
// The API key and stored users.password values are never written to the fixtures.

var fs = require('fs');
var path = require('path');
var qs = require('querystring');
var createClient = require('../support/http-client');

var COLLECTIONS = ['users', 'projects', 'productbacklog', 'sprints', 'tasks'];
var MISSING_ID = '000000000000000000000000';
var CREATED = { $ref: 'created' };

function oid(doc) {
  return doc && doc._id && doc._id.$oid;
}

function inQuery(docs) {
  return { _id: { $in: docs.slice(0, 2).map(function(d) { return { $oid: oid(d) }; }) } };
}

// Filtered queries per collection, mirroring the resource helpers.
function filteredQueries(coll, docs) {
  var s = docs[0];
  if (!s) { return []; }
  switch (coll) {
    case 'users':
      return [
        { name: 'query-by-email', q: { email: s.email } },                                 // uniqueEmail validator
        { name: 'query-by-email-no-match', q: { email: 'ws1-no-such-user@example.invalid' } },
        { name: 'query-by-ids-in', q: inQuery(docs) }                                       // Users.getByIds(project.teamMembers)
      ];
    case 'productbacklog':
      return [
        { name: 'query-by-projectId', q: { projectId: s.projectId } },                      // ProductBacklog.forProject
        { name: 'query-by-ids-in', q: inQuery(docs) }                                       // ProductBacklog.getByIds(sprint.sprintBacklog)
      ];
    case 'sprints':
      return [{ name: 'query-by-projectId', q: { projectId: s.projectId } }];                 // Sprints.forProject
    case 'tasks':
      return [
        { name: 'query-by-projectId', q: { projectId: s.projectId } },                      // Tasks.forProject
        { name: 'query-by-sprintId', q: { sprintId: s.sprintId } },                         // Tasks.forSprint
        { name: 'query-by-productBacklogItem', q: { productBacklogItem: s.productBacklogItemId || s.productBacklogItem } }, // Tasks.forProductBacklogItem
        { name: 'query-by-userId', q: { userId: s.assignedUserId || s.userId } }            // Tasks.forUser
      ];
    default:
      return [];                                                                             // Projects.forUser uses q={}
  }
}

// Bodies shaped like the documents the client edit forms save.
function writeBodies(coll, docs) {
  var s = docs[0] || {};
  var create;
  switch (coll) {
    case 'users':
      create = { email: 'ws1-safety-net@example.invalid', password: 'ws1-safety-net', firstName: 'Safety', lastName: 'Net', admin: false };
      break;
    case 'projects':
      create = { name: 'WS1 safety-net project', desc: 'temporary fixture document', productOwner: s.productOwner, scrumMaster: s.scrumMaster, teamMembers: s.teamMembers || [] };
      break;
    case 'productbacklog':
      create = { projectId: s.projectId, name: 'WS1 safety-net backlog item', desc: 'temporary fixture document', priority: 99, estimation: 1 };
      break;
    case 'sprints':
      create = { projectId: s.projectId, name: 'WS1 safety-net sprint', start: '2013-10-01', end: '2013-10-14', capacity: 1, sprintBacklog: [] };
      break;
    case 'tasks':
      create = { projectId: s.projectId, sprintId: s.sprintId, productBacklogItemId: s.productBacklogItemId, name: 'WS1 safety-net task', desc: 'temporary fixture document', estimation: 1, remaining: 1, state: 'TODO', assignedUserId: s.assignedUserId };
      break;
  }
  var update = JSON.parse(JSON.stringify(create));
  update[coll === 'users' ? 'lastName' : 'name'] += ' (updated)';
  return { create: create, update: update };
}

// Stored user passwords never land in fixtures; replay compares them as '<redacted>'.
function redactPasswords(v) {
  if (Array.isArray(v)) { return v.map(redactPasswords); }
  if (v === null || typeof v !== 'object') { return v; }
  var out = {};
  Object.keys(v).forEach(function(k) { out[k] = k === 'password' && typeof v[k] === 'string' ? '<redacted>' : redactPasswords(v[k]); });
  return out;
}

function capture(opts, cb) {
  var client = createClient(opts.gatewayUrl, { insecure: !!opts.insecure });
  var db = opts.db || 'ascrum';
  var log = opts.log || function() {};
  var results = {};

  function send(coll, ex, refs, done) {
    var id = ex.id && ex.id.$ref ? refs[ex.id.$ref] : ex.id;
    var query = { apiKey: opts.apiKey };
    Object.keys(ex.query || {}).forEach(function(k) { query[k] = ex.query[k]; });
    var p = '/databases/' + db + '/collections/' + coll + (id ? '/' + id : '') + '?' + qs.stringify(query);
    client.request(ex.method, p, { body: ex.body, xsrf: false }, function(err, res) {
      if (err) { return done(err); }
      var record = {
        name: ex.name,
        request: { method: ex.method, collection: coll, id: ex.id, query: ex.query || {}, body: ex.body },
        response: { status: res.status, contentType: res.headers['content-type'], nullQuirk: res.nullQuirk }
      };
      if (res.nullQuirk || res.json === undefined) {
        record.response.bodyText = res.text;
      } else {
        record.response.body = coll === 'users' ? redactPasswords(res.json) : res.json;
      }
      log(coll + ' ' + ex.name + ' -> ' + res.status + (res.nullQuirk ? ' " null "' : ''));
      done(null, record, res);
    });
  }

  function series(coll, exchanges, refs, done) {
    var out = [];
    var i = 0;
    (function next() {
      if (i >= exchanges.length) { return done(null, out); }
      var ex = exchanges[i++];
      send(coll, ex, refs, function(err, record, res) {
        if (err) { return done(err, out); }
        out.push(record);
        if (ex.captureAs && res.json && oid(res.json)) { refs[ex.captureAs] = oid(res.json); }
        next();
      });
    }());
  }

  var ci = 0;
  (function nextCollection() {
    if (ci >= COLLECTIONS.length) { return cb(null, results); }
    var coll = COLLECTIONS[ci++];
    send(coll, { name: 'list-all', method: 'GET', query: { q: '{}' } }, {}, function(err, listRecord, listRes) {
      if (err) { return cb(err); }
      var docs = Array.isArray(listRes.json) ? listRes.json : [];
      var exchanges = [];
      if (docs.length) {
        exchanges.push({ name: 'get-by-id-found', method: 'GET', id: oid(docs[0]) });
      }
      exchanges.push({ name: 'get-by-id-not-found', method: 'GET', id: MISSING_ID });
      filteredQueries(coll, docs).forEach(function(f) {
        exchanges.push({ name: f.name, method: 'GET', query: { q: JSON.stringify(f.q) } });
      });
      var bodies = writeBodies(coll, docs);
      exchanges.push(
        { name: 'create', method: 'POST', body: bodies.create, captureAs: 'created' },
        { name: 'get-created', method: 'GET', id: CREATED },
        { name: 'update-without-id', method: 'PUT', id: CREATED, body: bodies.update },
        { name: 'get-updated', method: 'GET', id: CREATED },
        { name: 'delete', method: 'DELETE', id: CREATED },
        { name: 'get-deleted', method: 'GET', id: CREATED }
      );
      var refs = {};
      series(coll, exchanges, refs, function(err, records) {
        var finish = function() {
          if (err) { return cb(err); }
          results[coll] = [listRecord].concat(records);
          nextCollection();
        };
        var deleted = records.some(function(r) { return r.name === 'delete' && r.response.status === 200; });
        if (refs.created && !deleted) {
          return send(coll, { name: 'cleanup', method: 'DELETE', id: refs.created }, {}, finish);
        }
        finish();
      });
    });
  }());
}

function writeFixtures(results, outDir, source) {
  if (!fs.existsSync(outDir)) { fs.mkdirSync(outDir); }
  Object.keys(results).forEach(function(coll) {
    var file = path.join(outDir, coll + '.json');
    fs.writeFileSync(file, JSON.stringify({ collection: coll, source: source, exchanges: results[coll] }, null, 2) + '\n');
  });
}

module.exports = capture;
Object.defineProperty(capture, 'writeFixtures', { value: writeFixtures });
Object.defineProperty(capture, 'COLLECTIONS', { value: COLLECTIONS });
Object.defineProperty(capture, 'redactPasswords', { value: redactPasswords });

if (require.main === module) {
  (function() {
    var url = require('url');
    var outDir = process.env.FIXTURES_OUT || path.join(__dirname, 'recorded');
    var db = process.env.GATEWAY_DB || 'ascrum';
    var run = function(gatewayUrl, apiKey, insecure, label, done) {
      capture({ gatewayUrl: gatewayUrl, apiKey: apiKey, db: db, insecure: insecure, log: console.log }, function(err, results) {
        if (err) {
          console.error('Capture failed:', err.stack || err);
          process.exit(1);
        }
        writeFixtures(results, outDir, { gateway: label, db: db, capturedAt: new Date().toISOString() });
        console.log('Fixtures written to ' + outDir);
        done();
      });
    };
    if (process.argv.indexOf('--emulator') >= 0) {
      var createEmulator = require('../support/mongolab-emulator');
      var emu = createEmulator({ seed: JSON.parse(fs.readFileSync(path.join(__dirname, 'seed.json'), 'utf8')) });
      emu.start(0, function(err, gatewayUrl) {
        run(gatewayUrl, emu.apiKey, true, 'local MongoLab emulator (test/support/mongolab-emulator.js + test/fixtures/seed.json)', function() { emu.stop(); });
      });
      return;
    }
    if (!process.env.GATEWAY_URL || !process.env.GATEWAY_API_KEY) {
      console.error('Set GATEWAY_URL (e.g. https://gateway.example.com/api/1) and GATEWAY_API_KEY, or pass --emulator.');
      process.exit(2);
    }
    run(process.env.GATEWAY_URL, process.env.GATEWAY_API_KEY, process.env.GATEWAY_INSECURE === '1',
      url.parse(process.env.GATEWAY_URL).host, function() {});
  }());
}
