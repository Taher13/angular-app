/*global process, setTimeout, clearTimeout */
// Framework-free runner for the nodeunit-style safety-net suites, so the exact same
// test files run on the Node 0.10 baseline (via `grunt nodeunit`) and on any newer
// Node used by later workstreams (where nodeunit 0.7 no longer loads).
//
// Usage: node test/support/run-contract.js test/auth-gate.js test/fixture-replay.js

var assert = require('assert');
var path = require('path');

var TEST_TIMEOUT_MS = 60000;

function flatten(obj, prefix, out) {
  Object.keys(obj).forEach(function(key) {
    if (key === 'setUp' || key === 'tearDown') { return; }
    var name = prefix ? prefix + ' - ' + key : key;
    if (typeof obj[key] === 'function') {
      out.push({ name: name, fn: obj[key] });
    } else if (obj[key] && typeof obj[key] === 'object') {
      flatten(obj[key], name, out);
    }
  });
  return out;
}

function makeTest(failures, done) {
  var test = { expect: function() {}, done: done };
  ['ok', 'equal', 'notEqual', 'deepEqual', 'notDeepEqual', 'strictEqual', 'notStrictEqual', 'throws', 'doesNotThrow', 'ifError'].forEach(function(name) {
    test[name] = function() {
      try {
        assert[name].apply(assert, arguments);
      } catch (e) {
        failures.push(e.message);
      }
    };
  });
  test.equals = test.equal;
  test.same = test.deepEqual;
  return test;
}

function runFile(file, results, cb) {
  var mod = require(path.resolve(file));
  var tests = flatten(mod, '', []);
  var i = 0;
  console.log('\n' + path.basename(file));
  (function next() {
    if (i >= tests.length) { return cb(); }
    var t = tests[i++];
    var failures = [];
    var finished = false;
    var timer;
    var finish = function() {
      if (finished) { return; }
      finished = true;
      clearTimeout(timer);
      process.removeListener('uncaughtException', onUncaught);
      results.total++;
      if (failures.length) {
        results.failed++;
        console.log('  \u2717 ' + t.name);
        failures.forEach(function(f) { console.log('      ' + f); });
      } else {
        console.log('  \u2713 ' + t.name);
      }
      setTimeout(next, 0);
    };
    var onUncaught = function(err) {
      failures.push('Uncaught: ' + (err && err.stack || err));
      finish();
    };
    process.on('uncaughtException', onUncaught);
    timer = setTimeout(function() {
      failures.push('Timed out after ' + TEST_TIMEOUT_MS + 'ms');
      finish();
    }, TEST_TIMEOUT_MS);
    try {
      t.fn(makeTest(failures, finish));
    } catch (e) {
      failures.push('Threw: ' + (e && e.stack || e));
      finish();
    }
  }());
}

if (require.main === module) {
  (function() {
    var files = process.argv.slice(2);
    var results = { total: 0, failed: 0 };
    var idx = 0;
    (function nextFile() {
      if (idx >= files.length) {
        console.log('\n' + (results.total - results.failed) + '/' + results.total + ' tests passed');
        process.exit(results.failed ? 1 : 0);
      }
      runFile(files[idx++], results, nextFile);
    }());
  }());
}
