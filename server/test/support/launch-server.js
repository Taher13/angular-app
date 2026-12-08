/*global process */
// Starts the UNMODIFIED production server (server/server.js) for black-box tests.
// Test-only adjustments, applied before server.js is loaded:
//   - config.mongo.dbUrl / apiKey  <- GATEWAY_URL / GATEWAY_API_KEY (stopgap gateway or local emulator)
//   - config.server.listenPort / securePort <- SAFETY_NET_PORT / SAFETY_NET_SECURE_PORT
//   - the `open` module (launches a browser on start) is stubbed out
//   - lib/mongo-proxy.js drops the port of the gateway URL (it only forwards hostname),
//     so when GATEWAY_URL has an explicit port it is re-injected into https.request calls.
//
// Usage: GATEWAY_URL=https://127.0.0.1:8443/api/1 GATEWAY_API_KEY=k node test/support/launch-server.js

if (require.main === module) {
  (function() {
    var path = require('path');
    var url = require('url');
    var https = require('https');
    var Module = require('module');
    var serverDir = path.join(__dirname, '..', '..');
    var config = require(path.join(serverDir, 'config.js'));

    if (process.env.GATEWAY_URL) {
      config.mongo.dbUrl = process.env.GATEWAY_URL.replace(/\/+$/, '');
    }
    if (process.env.GATEWAY_API_KEY) {
      config.mongo.apiKey = process.env.GATEWAY_API_KEY;
    }
    if (process.env.SAFETY_NET_PORT) {
      config.server.listenPort = parseInt(process.env.SAFETY_NET_PORT, 10);
    }
    if (process.env.SAFETY_NET_SECURE_PORT) {
      config.server.securePort = parseInt(process.env.SAFETY_NET_SECURE_PORT, 10);
    }

    var originalLoad = Module._load;
    Module._load = function(request) {
      if (request === 'open') {
        return function() {};
      }
      return originalLoad.apply(this, arguments);
    };

    var gateway = url.parse(config.mongo.dbUrl);
    if (gateway.port) {
      var originalRequest = https.request;
      https.request = function(options, cb) {
        if (options && typeof options === 'object' && options.hostname === gateway.hostname && !options.port) {
          options.port = gateway.port;
        }
        return originalRequest.call(https, options, cb);
      };
    }

    require(path.join(serverDir, 'server.js'));
  }());
}
