/*global Buffer */
// Minimal cookie-aware HTTP(S) client for the black-box safety-net tests.
// ES5 only so the same file runs on the Node 0.10 baseline and on modern Node.
// Helpers are attached non-enumerably because grunt-contrib-nodeunit loads every
// test/**/*.js file and would treat enumerable exported functions as tests.

var http = require('http');
var https = require('https');
var url = require('url');

var PROTECT_JSON_PREFIX = ")]}',\n";
var NOT_FOUND_BODY = ' null ';

function parseBody(raw, contentType) {
  var out = { raw: raw, prefixed: false, text: raw, json: undefined, nullQuirk: false };
  if (raw.indexOf(PROTECT_JSON_PREFIX) === 0) {
    out.prefixed = true;
    out.text = raw.slice(PROTECT_JSON_PREFIX.length);
  }
  if (out.text === NOT_FOUND_BODY) {
    out.nullQuirk = true;
    out.json = null;
    return out;
  }
  if (/json/i.test(contentType || '') && out.text.length) {
    try {
      out.json = JSON.parse(out.text);
    } catch (e) {
      out.jsonError = e.message;
    }
  }
  return out;
}

function createClient(baseUrl, options) {
  options = options || {};
  var base = url.parse(baseUrl);
  var basePath = (base.pathname || '/').replace(/\/+$/, '');
  var jar = {};

  function storeCookies(setCookie) {
    (setCookie || []).forEach(function(c) {
      var pair = c.split(';')[0];
      var i = pair.indexOf('=');
      if (i > 0) {
        jar[pair.slice(0, i).trim()] = pair.slice(i + 1).trim();
      }
    });
  }

  function cookieHeader() {
    return Object.keys(jar).map(function(k) { return k + '=' + jar[k]; }).join('; ');
  }

  function xsrfToken() {
    return jar['XSRF-TOKEN'] ? decodeURIComponent(jar['XSRF-TOKEN']) : undefined;
  }

  function request(method, path, opts, cb) {
    if (typeof opts === 'function') {
      cb = opts;
      opts = {};
    }
    var headers = { 'Accept': 'application/json, text/plain, */*' };
    Object.keys(opts.headers || {}).forEach(function(k) { headers[k] = opts.headers[k]; });
    var payload;
    if (opts.body !== undefined) {
      payload = JSON.stringify(opts.body);
      headers['Content-Type'] = 'application/json;charset=utf-8';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    if (opts.xsrf !== false && xsrfToken() && headers['X-XSRF-TOKEN'] === undefined) {
      headers['X-XSRF-TOKEN'] = xsrfToken();
    }
    var cookies = cookieHeader();
    if (cookies && opts.cookies !== false) {
      headers.Cookie = cookies;
    }
    var mod = base.protocol === 'https:' ? https : http;
    var req = mod.request({
      hostname: base.hostname,
      port: base.port,
      path: basePath + path,
      method: method,
      headers: headers,
      agent: false,
      rejectUnauthorized: !options.insecure
    }, function(res) {
      var chunks = [];
      res.on('data', function(c) { chunks.push(c); });
      res.on('end', function() {
        storeCookies(res.headers['set-cookie']);
        var result = parseBody(Buffer.concat(chunks).toString('utf8'), res.headers['content-type']);
        result.status = res.statusCode;
        result.headers = res.headers;
        result.setCookies = res.headers['set-cookie'] || [];
        cb(null, result);
      });
    });
    req.on('error', function(err) { cb(err); });
    req.end(payload);
  }

  return {
    request: request,
    get: function(path, opts, cb) { return request('GET', path, opts, cb); },
    post: function(path, opts, cb) { return request('POST', path, opts, cb); },
    put: function(path, opts, cb) { return request('PUT', path, opts, cb); },
    del: function(path, opts, cb) { return request('DELETE', path, opts, cb); },
    cookies: function() { return jar; },
    setCookies: function(cookies) {
      jar = {};
      Object.keys(cookies).forEach(function(k) { jar[k] = cookies[k]; });
    },
    xsrfToken: xsrfToken
  };
}

Object.defineProperty(createClient, 'parseBody', { value: parseBody });
Object.defineProperty(createClient, 'PROTECT_JSON_PREFIX', { value: PROTECT_JSON_PREFIX });
Object.defineProperty(createClient, 'NOT_FOUND_BODY', { value: NOT_FOUND_BODY });

module.exports = createClient;
