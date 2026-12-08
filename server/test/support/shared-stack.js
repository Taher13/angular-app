// One emulator + unmodified server per test file, started lazily by the first test
// and stopped by the file's final "teardown" test.
var startStack = require('./stack');

module.exports = function sharedStack(name) {
  var stack = null;
  var waiting = [];
  var starting = false;
  return {
    get: function(cb) {
      if (stack) { return cb(null, stack); }
      waiting.push(cb);
      if (starting) { return; }
      starting = true;
      startStack({ name: name }, function(err, s) {
        stack = s;
        starting = false;
        var w = waiting;
        waiting = [];
        w.forEach(function(fn) { fn(err, s); });
      });
    },
    stop: function(cb) {
      if (!stack) { return cb(); }
      var s = stack;
      stack = null;
      s.stop(cb);
    }
  };
};
