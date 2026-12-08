/*global process, setTimeout */
// Starts the system under test for the safety-net suites:
//   local (default): MongoLab emulator seeded with test/fixtures/seed.json + unmodified server.js
//   external:        SAFETY_NET_TARGET_URL=<base url of a running candidate server>; the candidate
//                    must already hold the seed.json data. GATEWAY_URL/GATEWAY_API_KEY optionally
//                    point at its gateway for gateway-mode fixture replay.
// SAFETY_NET_SERVER_NODE selects the node binary for server.js (defaults to the current one).

var fs = require('fs');
var os = require('os');
var net = require('net');
var path = require('path');
var spawn = require('child_process').spawn;
var createEmulator = require('./mongolab-emulator');
var createClient = require('./http-client');

function freePort(cb) {
  var srv = net.createServer();
  srv.listen(0, '127.0.0.1', function() {
    var port = srv.address().port;
    srv.close(function() { cb(null, port); });
  });
}

function waitForServer(targetUrl, deadline, cb) {
  createClient(targetUrl).get('/current-user', function(err, res) {
    if (!err && res.status === 200) {
      return cb();
    }
    if (Date.now() > deadline) {
      return cb(new Error('Server did not start at ' + targetUrl + (err ? ': ' + err.message : '')));
    }
    setTimeout(function() { waitForServer(targetUrl, deadline, cb); }, 200);
  });
}

function loadSeed() {
  return JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'seed.json'), 'utf8'));
}

function startStack(opts, cb) {
  opts = opts || {};
  if (process.env.SAFETY_NET_TARGET_URL) {
    return cb(null, {
      external: true,
      targetUrl: process.env.SAFETY_NET_TARGET_URL.replace(/\/+$/, ''),
      gatewayUrl: process.env.GATEWAY_URL,
      apiKey: process.env.GATEWAY_API_KEY,
      stop: function(done) { done(); }
    });
  }

  var emulator = createEmulator({ seed: loadSeed() });
  emulator.start(0, function(err, gatewayUrl) {
    if (err) { return cb(err); }
    freePort(function(err, port) {
      freePort(function(err2, securePort) {
        var logFile = path.join(os.tmpdir(), 'safety-net-' + (opts.name || 'server') + '-' + port + '.log');
        var log = fs.openSync(logFile, 'w');
        var env = {};
        Object.keys(process.env).forEach(function(k) { env[k] = process.env[k]; });
        env.GATEWAY_URL = gatewayUrl;
        env.GATEWAY_API_KEY = emulator.apiKey;
        env.SAFETY_NET_PORT = String(port);
        env.SAFETY_NET_SECURE_PORT = String(securePort);
        env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
        var nodeBin = process.env.SAFETY_NET_SERVER_NODE || process.execPath;
        var child = spawn(nodeBin, [path.join(__dirname, 'launch-server.js')], {
          cwd: path.join(__dirname, '..', '..'),
          env: env,
          stdio: ['ignore', log, log]
        });
        var exited = false;
        child.on('exit', function() { exited = true; });
        var targetUrl = 'http://127.0.0.1:' + port;
        var stack = {
          external: false,
          targetUrl: targetUrl,
          gatewayUrl: gatewayUrl,
          apiKey: emulator.apiKey,
          emulator: emulator,
          logFile: logFile,
          stop: function(done) {
            emulator.stop();
            if (exited) { return done(); }
            child.on('exit', function() { done(); });
            child.kill();
          }
        };
        waitForServer(targetUrl, Date.now() + 30000, function(err) {
          if (err) {
            err.message += ' (server log: ' + logFile + ')';
            return stack.stop(function() { cb(err); });
          }
          cb(null, stack);
        });
      });
    });
  });
}

Object.defineProperty(startStack, 'loadSeed', { value: loadSeed });

module.exports = startStack;
