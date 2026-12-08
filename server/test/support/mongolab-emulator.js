/*global process, Buffer */
// In-memory emulator of the MongoLab REST API v1 (the "stopgap gateway") used by
// the WS1 safety net when no real gateway is reachable. It reproduces the quirks
// the client/server depend on:
//   - Extended JSON ids: { "_id": { "$oid": "<24-hex>" } }
//   - GET/PUT/DELETE of an unknown id answers HTTP 200 with the raw body " null "
//   - q (JSON filter with $oid/$in), c=true (count), s (sort), sk/l (paging)
//   - apiKey query parameter is required
//
// Standalone: node test/support/mongolab-emulator.js [--port 8443] [--seed test/fixtures/seed.json] [--api-key k] [--http]

var fs = require('fs');
var path = require('path');
var url = require('url');
var http = require('http');
var net = require('net');
var tls = require('tls');
var crypto = require('crypto');

var NOT_FOUND_BODY = ' null ';
var DEFAULT_LIMIT = 1000;

function clone(v) {
  return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function oidValue(v) {
  if (isPlainObject(v) && typeof v.$oid === 'string') {
    return v.$oid;
  }
  return undefined;
}

function scalarEquals(a, b) {
  var ao = oidValue(a), bo = oidValue(b);
  if (ao !== undefined || bo !== undefined) {
    return ao === bo;
  }
  return JSON.stringify(a) === JSON.stringify(b);
}

function valueMatches(docValue, cond) {
  if (isPlainObject(cond) && oidValue(cond) === undefined) {
    var keys = Object.keys(cond);
    if (keys.length && keys[0].charAt(0) === '$') {
      return keys.every(function(op) {
        var arg = cond[op];
        switch (op) {
          case '$in':
            return arg.some(function(c) { return valueMatches(docValue, c); });
          case '$nin':
            return !arg.some(function(c) { return valueMatches(docValue, c); });
          case '$ne':
            return !valueMatches(docValue, arg);
          case '$exists':
            return (docValue !== undefined) === Boolean(arg);
          default:
            throw new Error('Unsupported query operator ' + op);
        }
      });
    }
  }
  if (Array.isArray(docValue) && !Array.isArray(cond)) {
    return docValue.some(function(item) { return scalarEquals(item, cond); });
  }
  return scalarEquals(docValue, cond);
}

function getPath(doc, dotted) {
  return dotted.split('.').reduce(function(v, key) {
    return v === undefined || v === null ? undefined : v[key];
  }, doc);
}

function matches(doc, query) {
  return Object.keys(query || {}).every(function(key) {
    return valueMatches(getPath(doc, key), query[key]);
  });
}

function newOid() {
  var hex = Math.floor(Date.now() / 1000).toString(16);
  while (hex.length < 8) { hex = '0' + hex; }
  return hex + crypto.randomBytes(8).toString('hex');
}

function createEmulator(options) {
  options = options || {};
  var apiKey = options.apiKey || 'safety-net-api-key';
  var dbs = {};
  var server = null;

  function reset(seed) {
    dbs = {};
    var data = clone(seed || {});
    Object.keys(data).forEach(function(db) {
      dbs[db] = {};
      Object.keys(data[db]).forEach(function(coll) {
        dbs[db][coll] = data[db][coll];
      });
    });
  }

  function send(res, status, body) {
    var raw = typeof body === 'string' ? body : JSON.stringify(body, null, 2);
    res.writeHead(status, {
      'Content-Type': 'application/json;charset=utf-8',
      'Content-Length': Buffer.byteLength(raw)
    });
    res.end(raw);
  }

  function findIndexById(docs, id) {
    for (var i = 0; i < docs.length; i++) {
      var docId = oidValue(docs[i]._id) || docs[i]._id;
      if (docId === id) { return i; }
    }
    return -1;
  }

  function handle(req, res, rawBody) {
    var parsed = url.parse(req.url, true);
    var parts = parsed.pathname.replace(/\/+$/, '').split('/').filter(Boolean);
    var query = parsed.query;
    var body;

    // /api/1/databases[/:db/collections[/:coll[/:id]]]
    if (parts[0] !== 'api' || parts[1] !== '1' || parts[2] !== 'databases') {
      return send(res, 404, { message: 'Not found.' });
    }
    if (query.apiKey !== apiKey) {
      return send(res, 401, { message: 'Please provide a valid API key.' });
    }
    var dbName = parts[3];
    if (!dbName) {
      return send(res, 200, Object.keys(dbs));
    }
    if (!dbs[dbName]) {
      return send(res, 404, { message: 'Database not found.' });
    }
    var db = dbs[dbName];
    if (parts[4] !== 'collections') {
      return send(res, 404, { message: 'Not found.' });
    }
    var collName = parts[5];
    if (!collName) {
      return send(res, 200, Object.keys(db));
    }
    var docs = db[collName] || (db[collName] = []);
    var id = parts[6] ? decodeURIComponent(parts[6]) : undefined;

    if (req.method === 'POST' || req.method === 'PUT') {
      try {
        body = rawBody ? JSON.parse(rawBody) : {};
      } catch (e) {
        return send(res, 400, { message: 'Invalid JSON body.' });
      }
    }

    if (id === undefined) {
      if (req.method === 'GET') {
        var filter = query.q ? JSON.parse(query.q) : {};
        var result = docs.filter(function(d) { return matches(d, filter); });
        if (query.s) {
          var sort = JSON.parse(query.s);
          result.sort(function(a, b) {
            var keys = Object.keys(sort);
            for (var i = 0; i < keys.length; i++) {
              var av = JSON.stringify(getPath(a, keys[i])), bv = JSON.stringify(getPath(b, keys[i]));
              if (av !== bv) { return (av < bv ? -1 : 1) * sort[keys[i]]; }
            }
            return 0;
          });
        }
        if (query.c === 'true') {
          return send(res, 200, String(result.length));
        }
        var skip = parseInt(query.sk || '0', 10);
        var limit = parseInt(query.l || String(DEFAULT_LIMIT), 10);
        return send(res, 200, clone(result.slice(skip, skip + limit)));
      }
      if (req.method === 'POST') {
        var toInsert = Array.isArray(body) ? body : [body];
        toInsert.forEach(function(d) {
          if (d._id === undefined) { d._id = { $oid: newOid() }; }
          docs.push(d);
        });
        return send(res, 200, Array.isArray(body) ? { n: toInsert.length } : clone(body));
      }
      return send(res, 405, { message: 'Method not allowed.' });
    }

    var idx = findIndexById(docs, id);
    if (req.method === 'GET') {
      return idx < 0 ? send(res, 200, NOT_FOUND_BODY) : send(res, 200, clone(docs[idx]));
    }
    if (req.method === 'PUT') {
      if (idx < 0) { return send(res, 200, NOT_FOUND_BODY); }
      var existingId = docs[idx]._id;
      var updated;
      if (Object.keys(body).some(function(k) { return k.charAt(0) === '$'; })) {
        updated = clone(docs[idx]);
        Object.keys(body.$set || {}).forEach(function(k) { updated[k] = body.$set[k]; });
        Object.keys(body.$unset || {}).forEach(function(k) { delete updated[k]; });
      } else {
        updated = body;
      }
      delete updated._id;
      var replaced = { _id: existingId };
      Object.keys(updated).forEach(function(k) { replaced[k] = updated[k]; });
      docs[idx] = replaced;
      return send(res, 200, clone(replaced));
    }
    if (req.method === 'DELETE') {
      if (idx < 0) { return send(res, 200, NOT_FOUND_BODY); }
      var removed = docs.splice(idx, 1)[0];
      return send(res, 200, clone(removed));
    }
    return send(res, 405, { message: 'Method not allowed.' });
  }

  // A deliberately lenient HTTP/1.1 reader instead of http.createServer: the
  // production proxy (lib/mongo-proxy.js) writes a "{}" body on GET/DELETE without
  // Content-Length or chunked encoding, which node's strict parser rejects by
  // destroying the socket. The real gateway answered those requests, so the
  // emulator reads the head, takes the body by Content-Length/chunked if present,
  // ignores any undeclared trailing bytes and answers with Connection: close.
  function decodeChunked(buf) {
    var out = [];
    var pos = 0;
    while (true) {
      var lineEnd = buf.indexOf('\r\n', pos);
      if (lineEnd < 0) { return null; }
      var size = parseInt(buf.slice(pos, lineEnd), 16);
      if (isNaN(size)) { return null; }
      if (size === 0) { return out.join(''); }
      if (buf.length < lineEnd + 2 + size + 2) { return null; }
      out.push(buf.substr(lineEnd + 2, size));
      pos = lineEnd + 2 + size + 2;
    }
  }

  function connectionListener(socket) {
    var buf = '';
    var handled = false;
    socket.on('error', function() {});
    socket.on('data', function(chunk) {
      if (handled) { return; }
      buf += chunk.toString('binary');
      var headEnd = buf.indexOf('\r\n\r\n');
      if (headEnd < 0) { return; }
      var lines = buf.slice(0, headEnd).split('\r\n');
      var requestLine = lines.shift().split(' ');
      var headers = {};
      lines.forEach(function(line) {
        var i = line.indexOf(':');
        if (i > 0) { headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim(); }
      });
      var rest = buf.slice(headEnd + 4);
      var body;
      if (headers['content-length'] !== undefined) {
        var len = parseInt(headers['content-length'], 10);
        if (rest.length < len) { return; }
        body = rest.slice(0, len);
      } else if (/chunked/i.test(headers['transfer-encoding'] || '')) {
        body = decodeChunked(rest);
        if (body === null) { return; }
      } else {
        body = (requestLine[0] === 'POST' || requestLine[0] === 'PUT') ? rest : '';
      }
      handled = true;
      var req = { method: requestLine[0], url: requestLine[1], headers: headers };
      var res = {
        status: 200,
        headers: {},
        writeHead: function(status, hdrs) { this.status = status; this.headers = hdrs; },
        end: function(raw) {
          var head = 'HTTP/1.1 ' + this.status + ' ' + (http.STATUS_CODES[this.status] || '') + '\r\n';
          var h = this.headers;
          Object.keys(h).forEach(function(k) { head += k + ': ' + h[k] + '\r\n'; });
          socket.end(head + 'Connection: close\r\n\r\n' + raw);
        }
      };
      try {
        handle(req, res, new Buffer(body, 'binary').toString('utf8'));
      } catch (e) {
        send(res, 400, { message: e.message });
      }
    });
  }

  reset(options.seed);

  return {
    apiKey: apiKey,
    reset: reset,
    dump: function() { return clone(dbs); },
    start: function(port, cb) {
      if (options.http) {
        server = net.createServer(connectionListener);
      } else {
        var certDir = path.join(__dirname, '..', '..', 'cert');
        var tlsOptions = {
          key: fs.readFileSync(path.join(certDir, 'privatekey.pem')),
          cert: fs.readFileSync(path.join(certDir, 'certificate.pem'))
        };
        // server/cert is a 1024-bit SHA-1 cert; OpenSSL 3 (Node >= 17) refuses it at
        // the default security level, so lower it for this local test server only.
        if (tls.DEFAULT_MIN_VERSION) {
          tlsOptions.ciphers = 'DEFAULT:@SECLEVEL=0';
          tlsOptions.minVersion = 'TLSv1';
        }
        server = tls.createServer(tlsOptions, connectionListener);
      }
      server.listen(port || 0, '127.0.0.1', function() {
        var addr = server.address();
        cb(null, (options.http ? 'http' : 'https') + '://127.0.0.1:' + addr.port + '/api/1', addr.port);
      });
    },
    stop: function(cb) {
      if (!server) { return cb && cb(); }
      server.close(function() { if (cb) { cb(); } });
      server = null;
    }
  };
}

module.exports = createEmulator;

if (require.main === module) {
  (function() {
    var args = process.argv.slice(2);
    function arg(name, dflt) {
      var i = args.indexOf(name);
      return i >= 0 ? args[i + 1] : dflt;
    }
    var seedFile = arg('--seed', path.join(__dirname, '..', 'fixtures', 'seed.json'));
    var emu = createEmulator({
      apiKey: arg('--api-key', process.env.GATEWAY_API_KEY),
      http: args.indexOf('--http') >= 0,
      seed: JSON.parse(fs.readFileSync(seedFile, 'utf8'))
    });
    emu.start(parseInt(arg('--port', '8443'), 10), function(err, baseUrl) {
      console.log('MongoLab emulator listening: GATEWAY_URL=' + baseUrl + ' GATEWAY_API_KEY=' + emu.apiKey);
    });
  }());
}
