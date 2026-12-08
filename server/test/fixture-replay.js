/*global process */
// Replays test/fixtures/recorded/*.json against the candidate backend.
// Default candidate: unmodified server/server.js on top of the local MongoLab emulator
// seeded with test/fixtures/seed.json (strict: bodies must match byte-for-byte modulo
// freshly generated ids). Set SAFETY_NET_TARGET_URL to replay against another backend
// (structure/status/$oid/prefix checks; REPLAY_STRICT=1 for deep equality).

var replay = require('./fixtures/replay');
var createEmulator = require('./support/mongolab-emulator');
var startStack = require('./support/stack');
var shared = require('./support/shared-stack')('fixture-replay');

function summarize(test, report) {
  report.failures.forEach(function(f) {
    test.ok(false, f.collection + ' ' + f.name + ': ' + f.errors.join('; '));
  });
  test.ok(report.total >= 50, 'replayed ' + report.total + ' exchanges');
  test.equal(report.passed, report.total);
}

module.exports = {
  'server mode: fixtures replay against the Express app (protectJSON, XSRF, admin session)': function(test) {
    shared.get(function(err, stack) {
      test.ifError(err);
      replay({
        target: stack.targetUrl,
        mode: 'server',
        strict: stack.external ? process.env.REPLAY_STRICT === '1' : true,
        email: process.env.SAFETY_NET_ADMIN_EMAIL || 'admin@abc.com',
        password: process.env.SAFETY_NET_ADMIN_PASSWORD || 'changeme'
      }, function(err, report) {
        test.ifError(err);
        if (report) { summarize(test, report); }
        test.done();
      });
    });
  },

  'gateway mode: fixtures replay against a MongoLab-REST gateway directly': function(test) {
    var emu = createEmulator({ seed: startStack.loadSeed() });
    emu.start(0, function(err, gatewayUrl) {
      replay({ target: gatewayUrl, mode: 'gateway', apiKey: emu.apiKey, strict: true, insecure: true }, function(err, report) {
        test.ifError(err);
        if (report) { summarize(test, report); }
        emu.stop();
        test.done();
      });
    });
  },

  'harness rejects contract drift': {
    'string _id instead of { $oid }': function(test) {
      var errors = [];
      replay.checkOids([{ _id: '525400000000000000000001', name: 'x' }], 'body', errors);
      test.equal(errors.length, 1);
      test.done();
    },
    'malformed $oid (not 24-hex)': function(test) {
      var errors = [];
      replay.checkOids({ _id: { $oid: 'XYZ' }, ref: { $oid: '1234' } }, 'body', errors);
      test.equal(errors.length, 2);
      test.done();
    },
    'missing / extra / retyped fields': function(test) {
      var errors = [];
      replay.compareShape({ _id: { $oid: 'a' }, name: 's', n: 1 }, { _id: 'a', name: 's', extra: true }, 'body', errors);
      test.deepEqual(errors.sort(), [
        'body._id: expected {$oid}, got string ("a")',
        'body.extra: unexpected field',
        'body.n: missing'
      ]);
      test.done();
    },
    'empty vs non-empty arrays': function(test) {
      var errors = [];
      replay.compareShape([{ a: 1 }], [], 'body', errors);
      test.equal(errors.length, 1);
      test.done();
    }
  },

  'teardown': function(test) {
    shared.stop(test.done);
  }
};
