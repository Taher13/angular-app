/*global process, Promise */
// Exercises scripts/spot-check.js against two local MongoLab emulators (source = seed,
// target = seed after a simulated WS4 import). Set SPOT_CHECK_TEST_MONGO_URI (and have the
// `mongodb` driver resolvable) to also exercise the Atlas/driver adapter against a real mongod.

var spotCheck = require('../scripts/spot-check');
var createEmulator = require('./support/mongolab-emulator');
var loadSeed = require('./support/stack').loadSeed;

var FAKE_HASH = '$2b$10$' + new Array(54).join('a');

function migrated() {
  var seed = loadSeed();
  seed.ascrum.users.forEach(function(u) { u.password = FAKE_HASH; });
  return seed;
}

function withEmulators(targetSeed, fn) {
  var src = createEmulator({ seed: loadSeed() });
  var tgt = createEmulator({ seed: targetSeed });
  src.start(0, function(err, srcUrl) {
    tgt.start(0, function(err, tgtUrl) {
      fn(spotCheck.restAdapter('source', srcUrl, src.apiKey, 'ascrum', true),
         spotCheck.restAdapter('target', tgtUrl, tgt.apiKey, 'ascrum', true),
         function() { src.stop(); tgt.stop(); });
    });
  });
}

function paths(report) {
  return report.diffs.map(function(d) { return d.collection + '/' + d.id + ' ' + d.path; }).sort();
}

module.exports = {
  'clean migration with bcrypt-hashed passwords passes (hashes flagged, not diffs)': function(test) {
    withEmulators(migrated(), function(source, target, stop) {
      spotCheck({ source: source, target: target }, function(err, report) {
        test.ifError(err);
        test.ok(report.ok, 'report ok');
        test.deepEqual(report.diffs, []);
        test.equal(report.passwords.bcryptTransformed, 4, 'all 4 seed users have referenced passwords');
        test.equal(report.sampledProjects.length, 3, 'all projects sampled when fewer than 20');
        test.ok(report.links.checked >= 20, 'links checked: ' + report.links.checked);
        test.ok(report.collections.users.checksumsMatch, 'users checksum excludes password');
        test.done(stop());
      });
    });
  },

  'non-string password holding a bcrypt hash is a diff, not a transform': function(test) {
    var seed = migrated();
    seed.ascrum.users[0].password = [FAKE_HASH];
    withEmulators(seed, function(source, target, stop) {
      spotCheck({ source: source, target: target }, function(err, report) {
        test.ok(!report.ok);
        test.equal(report.passwords.bcryptTransformed, 3);
        test.deepEqual(paths(report), ['users/' + seed.ascrum.users[0]._id.$oid + ' password']);
        test.done(stop());
      });
    });
  },

  'record moved into a sampled project from an unsampled one is a field diff': function(test) {
    var seed = migrated();
    seed.ascrum.productbacklog[3].projectId = '5254000000000000000000a1';
    withEmulators(seed, function(source, target, stop) {
      spotCheck({ source: source, target: target, projects: ['5254000000000000000000a1'] }, function(err, report) {
        test.ok(!report.ok);
        test.ok(paths(report).indexOf('productbacklog/5254000000000000000000b4 projectId') !== -1, JSON.stringify(paths(report)));
        test.done(stop());
      });
    });
  },

  'task and sprint moved between sampled projects are field diffs, not crashes or pre-existing links': function(test) {
    var seed = migrated();
    seed.ascrum.tasks[0].projectId = '5254000000000000000000a2';        // d1 leaves a1, its sprint c1 stays
    seed.ascrum.sprints[1].projectId = '5254000000000000000000a1';      // c2 joins a1 ...
    seed.ascrum.sprints[1].sprintBacklog = 'b4';                        // ... with a malformed backlog
    withEmulators(seed, function(source, target, stop) {
      spotCheck({ source: source, target: target, projects: ['5254000000000000000000a1', '5254000000000000000000a2'] }, function(err, report) {
        test.ifError(err);
        test.ok(!report.ok);
        var p = paths(report);
        test.ok(p.indexOf('tasks/5254000000000000000000d1 projectId') !== -1, JSON.stringify(p));
        test.ok(p.indexOf('sprints/5254000000000000000000c2 projectId') !== -1, JSON.stringify(p));
        test.deepEqual(report.links.preExistingDangling, []);
        test.done(stop());
      });
    });
  },

  'unhashed passwords are flagged, not diffs': function(test) {
    withEmulators(loadSeed(), function(source, target, stop) {
      spotCheck({ source: source, target: target }, function(err, report) {
        test.ok(report.ok);
        test.equal(report.passwords.unchanged, 4);
        test.equal(report.passwords.flagged.length, 4);
        test.done(stop());
      });
    });
  },

  'field diffs, broken task -> sprint -> project link, missing docs and counts are reported': function(test) {
    var seed = migrated();
    var db = seed.ascrum;
    db.projects[0].name = 'Renamed';                                   // a1 field diff
    db.tasks[0].sprintId = '5254000000000000000000c2';                 // d1 now points at a2's sprint
    db.productbacklog = db.productbacklog.filter(function(b) { return b._id.$oid !== '5254000000000000000000b3'; });
    db.users[1].password = 'changed-plaintext';                        // non-hash password change
    db.sprints[1].capacity = '10';                                     // type change number -> string
    withEmulators(seed, function(source, target, stop) {
      spotCheck({ source: source, target: target, sample: 2, projects: ['5254000000000000000000a1', '5254000000000000000000a2'] }, function(err, report) {
        test.ifError(err);
        test.ok(!report.ok);
        test.deepEqual(paths(report), [
          'productbacklog/5254000000000000000000b3 <document>',
          'projects/5254000000000000000000a1 name',
          'sprints/5254000000000000000000c2 capacity',
          'tasks/5254000000000000000000d1 sprintId',
          'tasks/5254000000000000000000d1 sprintId',
          'users/525400000000000000000002 password'
        ]);
        var link = report.diffs.filter(function(d) { return d.via === 'link'; })[0];
        test.ok(/sprints\/5254000000000000000000c2 belongs to project 5254000000000000000000a2/.test(link.target), link.target);
        test.equal(report.collections.productbacklog.sourceCount, 4);
        test.equal(report.collections.productbacklog.targetCount, 3);
        test.deepEqual(report.collections.productbacklog.missingInTarget, ['5254000000000000000000b3']);
        test.ok(!report.collections.projects.checksumsMatch);
        test.ok(report.collections.users.checksumsMatch, 'password change alone does not move the users checksum');
        test.ok(JSON.stringify(report).indexOf('changed-plaintext') < 0, 'passwords never appear in the report');
        test.done(stop());
      });
    });
  },

  'mongo driver adapter (optional, SPOT_CHECK_TEST_MONGO_URI)': function(test) {
    var uri = process.env.SPOT_CHECK_TEST_MONGO_URI;
    if (!uri) { return test.done(); }
    var mongodb = require('mongodb');
    var client = new mongodb.MongoClient(uri);
    var seed = migrated().ascrum;
    var toDriver = function(doc) {
      var out = {};
      Object.keys(doc).forEach(function(k) { out[k] = k === '_id' ? new mongodb.ObjectId(doc._id.$oid) : doc[k]; });
      return out;
    };
    client.connect().then(function() {
      var db = client.db('ascrum_spotcheck_test');
      return db.dropDatabase().then(function() {
        return Promise.all(Object.keys(seed).map(function(c) { return db.collection(c).insertMany(seed[c].map(toDriver)); }));
      });
    }).then(function() {
      var src = createEmulator({ seed: loadSeed() });
      src.start(0, function(err, srcUrl) {
        var target = spotCheck.mongoAdapter('mongo', uri, 'ascrum_spotcheck_test');
        spotCheck({ source: spotCheck.restAdapter('source', srcUrl, src.apiKey, 'ascrum', true), target: target }, function(err, report) {
          test.ifError(err);
          test.ok(report && report.ok, 'driver ObjectId _ids normalize to { $oid }');
          test.equal(report && report.passwords.bcryptTransformed, 4);
          src.stop();
          target.close(function() { client.close().then(function() { test.done(); }); });
        });
      });
    }, function(err) { test.ifError(err); test.done(); });
  }
};
