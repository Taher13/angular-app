/*global process, Buffer */
// WS4 data-migration spot-check: stopgap MongoLab-REST gateway (source) vs MongoDB Atlas (target).
//
//   GATEWAY_URL=https://<gateway>/api/1 GATEWAY_API_KEY=<key> \
//   ATLAS_URI='mongodb+srv://...' node scripts/spot-check.js [--sample 20] [--seed ws4] [--json report.json]
//
// Target alternatives: TARGET_GATEWAY_URL + TARGET_GATEWAY_API_KEY (another MongoLab-REST
// endpoint). ATLAS_URI needs the `mongodb` driver resolvable (WS3 adds it; until then NODE_PATH).
// Other env: GATEWAY_DB / ATLAS_DB (default ascrum), GATEWAY_INSECURE=1, SPOT_CHECK_PROJECTS=id,id.
//
// Checks:
//   1. per-collection document counts, id sets and canonical SHA-256 checksums
//      (users.password excluded from the checksum: WS4 bcrypt-hashes it on purpose);
//   2. ~20 sampled projects compared field-by-field together with everything they link to:
//      productbacklog -> project, sprint -> project (+ sprintBacklog items),
//      task -> sprint -> project, task -> productbacklog, project/task user references;
//      every link is resolved on both sides and must resolve identically;
//   3. users.password: a target value that is a bcrypt hash ($2a$/$2b$/$2y$) is reported as an
//      expected transform, never as a diff (verified against the plaintext when --verify-bcrypt
//      and bcrypt/bcryptjs is installed). A non-hash target value that differs is a diff.
// Exit code 0 only when there are no diffs and counts/checksums match.

var crypto = require('crypto');
var fs = require('fs');
var http = require('http');
var https = require('https');
var url = require('url');
var qs = require('querystring');

var COLLECTIONS = ['users', 'projects', 'productbacklog', 'sprints', 'tasks'];
var BCRYPT_RE = /^\$2[aby]\$\d{2}\$[.\/A-Za-z0-9]{53}$/;
var PAGE = 1000;

// ---- canonical form ---------------------------------------------------------------------

function isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

// Driver values (ObjectId, Date, Long, ...) and REST Extended JSON collapse to one form.
function normalize(v) {
  if (Array.isArray(v)) { return v.map(normalize); }
  if (v instanceof Date) { return { $date: v.toISOString() }; }
  if (v && typeof v === 'object') {
    var bsontype = v._bsontype;
    if (bsontype === 'ObjectId' || bsontype === 'ObjectID') { return { $oid: v.toHexString() }; }
    if (bsontype === 'Long' || bsontype === 'Int32' || bsontype === 'Double') { return Number(v.toString()); }
    if (bsontype === 'Decimal128') { return { $numberDecimal: v.toString() }; }
    if (Object.keys(v).length === 1 && v.$date !== undefined) {
      var d = isObject(v.$date) && v.$date.$numberLong ? Number(v.$date.$numberLong) : v.$date;
      return { $date: new Date(d).toISOString() };
    }
    var out = {};
    Object.keys(v).forEach(function(k) { out[k] = normalize(v[k]); });
    return out;
  }
  return v;
}

function canonical(v) {
  if (Array.isArray(v)) { return '[' + v.map(canonical).join(',') + ']'; }
  if (isObject(v)) {
    return '{' + Object.keys(v).sort().map(function(k) { return JSON.stringify(k) + ':' + canonical(v[k]); }).join(',') + '}';
  }
  return JSON.stringify(v === undefined ? null : v);
}

function idOf(doc) {
  var id = doc && doc._id;
  if (isObject(id) && typeof id.$oid === 'string') { return id.$oid; }
  return typeof id === 'string' ? id : canonical(id);
}

// Link fields hold plain hex strings in this app; accept { $oid } too in case WS4 converts them.
function refId(v) {
  if (isObject(v) && typeof v.$oid === 'string') { return v.$oid; }
  return typeof v === 'string' && v ? v : null;
}

function withoutPassword(doc) {
  var copy = {};
  Object.keys(doc).forEach(function(k) { if (k !== 'password') { copy[k] = doc[k]; } });
  return copy;
}

function checksum(coll, docs) {
  var hash = crypto.createHash('sha256');
  docs.map(function(d) { return coll === 'users' ? withoutPassword(d) : d; })
    .map(canonical).sort().forEach(function(line) { hash.update(line + '\n'); });
  return hash.digest('hex');
}

// ---- data sources -----------------------------------------------------------------------

function restAdapter(name, baseUrl, apiKey, db, insecure) {
  var base = url.parse(baseUrl.replace(/\/+$/, ''));
  var get = function(p, cb) {
    var mod = base.protocol === 'https:' ? https : http;
    var req = mod.request({
      hostname: base.hostname, port: base.port, method: 'GET', agent: false,
      path: base.pathname.replace(/\/+$/, '') + p,
      headers: { Accept: 'application/json' },
      rejectUnauthorized: !insecure
    }, function(res) {
      var chunks = [];
      res.on('data', function(c) { chunks.push(c); });
      res.on('end', function() {
        var text = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode !== 200) { return cb(new Error(name + ' GET ' + p.split('?')[0] + ' -> ' + res.statusCode + ' ' + text.slice(0, 200))); }
        var json;
        try { json = JSON.parse(text); } catch (e) { return cb(new Error(name + ' returned non-JSON: ' + text.slice(0, 200))); }
        cb(null, json);
      });
    });
    req.on('error', cb);
    req.end();
  };
  return {
    name: name,
    fetchAll: function(coll, cb) {
      var all = [];
      (function page(skip) {
        get('/databases/' + db + '/collections/' + coll + '?' + qs.stringify({ apiKey: apiKey, q: '{}', s: '{"_id":1}', l: PAGE, sk: skip }), function(err, docs) {
          if (err) { return cb(err); }
          all = all.concat(docs);
          if (docs.length === PAGE) { return page(skip + PAGE); }
          cb(null, all.map(normalize));
        });
      }(0));
    },
    close: function(cb) { cb(); }
  };
}

function mongoAdapter(name, uri, db) {
  var mongodb = require('mongodb');
  var client = new mongodb.MongoClient(uri);
  var connected = null;
  var connect = function(cb) {
    if (!connected) { connected = client.connect(); }
    connected.then(function() { cb(null, client.db(db)); }, cb);
  };
  return {
    name: name,
    fetchAll: function(coll, cb) {
      connect(function(err, database) {
        if (err) { return cb(err); }
        database.collection(coll).find({}).sort({ _id: 1 }).toArray().then(function(docs) {
          cb(null, docs.map(normalize));
        }, cb);
      });
    },
    close: function(cb) { client.close().then(function() { cb(); }, function() { cb(); }); }
  };
}

function loadAll(adapter, cb) {
  var data = {};
  var i = 0;
  (function next() {
    if (i >= COLLECTIONS.length) { return cb(null, data); }
    var coll = COLLECTIONS[i++];
    adapter.fetchAll(coll, function(err, docs) {
      if (err) { return cb(err); }
      data[coll] = docs;
      next();
    });
  }());
}

function index(docs) {
  var byId = {};
  docs.forEach(function(d) { byId[idOf(d)] = d; });
  return byId;
}

// ---- comparison -------------------------------------------------------------------------

function diffValues(a, b, p, out) {
  if (canonical(a) === canonical(b)) { return; }
  if (isObject(a) && isObject(b) && a.$oid === undefined && b.$oid === undefined) {
    var keys = {};
    Object.keys(a).concat(Object.keys(b)).forEach(function(k) { keys[k] = true; });
    Object.keys(keys).sort().forEach(function(k) {
      if (!(k in b)) { out.push({ path: p + k, source: a[k], target: '<missing>' }); }
      else if (!(k in a)) { out.push({ path: p + k, source: '<missing>', target: b[k] }); }
      else { diffValues(a[k], b[k], p + k + '.', out); }
    });
    return;
  }
  if (Array.isArray(a) && Array.isArray(b) && a.length === b.length) {
    a.forEach(function(v, i) { diffValues(v, b[i], p + i + '.', out); });
    return;
  }
  out.push({ path: p.replace(/\.$/, ''), source: a, target: b });
}

function verifyBcrypt(plain, hash) {
  var lib = null;
  try { lib = require('bcrypt'); } catch (e) {
    try { lib = require('bcryptjs'); } catch (e2) { return undefined; }
  }
  return lib.compareSync(String(plain), hash);
}

function sample(ids, n, seed) {
  var keyed = ids.map(function(id) {
    return { id: id, key: crypto.createHash('sha1').update(seed + ':' + id).digest('hex') };
  });
  keyed.sort(function(a, b) { return a.key < b.key ? -1 : a.key > b.key ? 1 : 0; });
  return keyed.slice(0, n).map(function(k) { return k.id; }).sort();
}

function spotCheck(opts, cb) {
  var sampleSize = opts.sample || 20;
  loadAll(opts.source, function(err, src) {
    if (err) { return cb(err); }
    loadAll(opts.target, function(err, tgt) {
      if (err) { return cb(err); }
      var report = {
        source: opts.source.name, target: opts.target.name,
        collections: {}, sampledProjects: [], diffs: [], links: { checked: 0, preExistingDangling: [] },
        passwords: { bcryptTransformed: 0, bcryptVerified: 0, unchanged: 0, flagged: [] }
      };
      var srcIdx = {}, tgtIdx = {};
      COLLECTIONS.forEach(function(coll) {
        srcIdx[coll] = index(src[coll]);
        tgtIdx[coll] = index(tgt[coll]);
        var missing = Object.keys(srcIdx[coll]).filter(function(id) { return !tgtIdx[coll][id]; });
        var extra = Object.keys(tgtIdx[coll]).filter(function(id) { return !srcIdx[coll][id]; });
        var c = {
          sourceCount: src[coll].length, targetCount: tgt[coll].length,
          sourceChecksum: checksum(coll, src[coll]), targetChecksum: checksum(coll, tgt[coll]),
          missingInTarget: missing.slice(0, 20), extraInTarget: extra.slice(0, 20)
        };
        if (coll === 'users') { c.checksumExcludes = ['password']; }
        c.countsMatch = c.sourceCount === c.targetCount && !missing.length && !extra.length;
        c.checksumsMatch = c.sourceChecksum === c.targetChecksum;
        report.collections[coll] = c;
      });

      var compared = {};
      var compareDoc = function(coll, id, via) {
        var key = coll + '/' + id;
        if (compared[key]) { return; }
        compared[key] = true;
        var a = srcIdx[coll][id];
        var b = tgtIdx[coll][id];
        if (!a) { return; }
        if (!b) {
          report.diffs.push({ collection: coll, id: id, via: via, path: '<document>', source: 'present', target: '<missing>' });
          return;
        }
        var fieldDiffs = [];
        if (coll === 'users') {
          diffValues(withoutPassword(a), withoutPassword(b), '', fieldDiffs);   // password: see audit below
        } else {
          diffValues(a, b, '', fieldDiffs);
        }
        fieldDiffs.forEach(function(d) {
          d.collection = coll; d.id = id; d.via = via;
          report.diffs.push(d);
        });
      };

      // Each side's own reference is resolved in that side's data; the outcome (ok / dangling /
      // pointing at another project) must be the same. With expectedProjectId the linked
      // document must belong to that project (task -> sprint -> project).
      var getPath = function(doc, p) {
        return p.split('.').reduce(function(v, k) { return v === undefined || v === null ? undefined : v[k]; }, doc);
      };
      var checkLink = function(fromColl, fromId, field, toColl, expectedProjectId) {
        var resolve = function(idx) {
          var from = idx[fromColl][fromId];
          var toId = from && refId(getPath(from, field));
          if (!from) { return { status: 'source document missing' }; }
          if (!toId) { return { status: 'unset' }; }
          var doc = idx[toColl][toId];
          if (!doc) { return { id: toId, status: toColl + '/' + toId + ' dangling' }; }
          if (expectedProjectId && refId(doc.projectId) !== expectedProjectId) {
            return { id: toId, status: toColl + '/' + toId + ' belongs to project ' + refId(doc.projectId) };
          }
          return { id: toId, status: 'ok' };
        };
        var s = resolve(srcIdx);
        if (s.status === 'unset' || !tgtIdx[fromColl][fromId]) { return; }   // missing docs are reported separately
        report.links.checked++;
        var t = resolve(tgtIdx);
        var label = fromColl + '/' + fromId + '.' + field;
        if (s.status !== t.status) {
          report.diffs.push({ collection: fromColl, id: fromId, via: 'link', path: field, source: label + ': ' + s.status, target: label + ': ' + t.status });
        } else if (s.status !== 'ok') {
          report.links.preExistingDangling.push(label + ': ' + s.status);
        }
        if (s.status === 'ok') { compareDoc(toColl, s.id, 'link from ' + fromColl + '/' + fromId); }
      };

      // users.password audit over every user (not only the sampled projects' members).
      src.users.forEach(function(a) {
        var id = idOf(a);
        var b = tgtIdx.users[id];
        if (!b) { return; }
        if (typeof b.password === 'string' && BCRYPT_RE.test(b.password) && a.password !== b.password) {
          report.passwords.bcryptTransformed++;
          if (!opts.verifyBcrypt) { return; }
          var ok = verifyBcrypt(a.password, b.password);
          if (ok === true) { report.passwords.bcryptVerified++; }
          if (ok === undefined) { report.passwords.flagged.push({ id: id, reason: 'bcrypt hash not verified (bcrypt/bcryptjs not installed)' }); }
          if (ok === false) {
            report.diffs.push({ collection: 'users', id: id, via: 'password audit', path: 'password', source: '<plaintext>', target: '<bcrypt hash does not match source plaintext>' });
          }
        } else if (a.password === b.password) {
          report.passwords.unchanged++;
          if (a.password !== undefined && !BCRYPT_RE.test(String(a.password))) {
            report.passwords.flagged.push({ id: id, reason: 'password still plaintext in target (expected bcrypt hash after WS4)' });
          }
        } else {
          report.diffs.push({ collection: 'users', id: id, via: 'password audit', path: 'password', source: '<redacted>', target: '<redacted, not a bcrypt hash>' });
        }
      });

      var projectIds = opts.projects && opts.projects.length ? opts.projects : sample(Object.keys(srcIdx.projects), sampleSize, opts.seed || 'ws4');
      projectIds.forEach(function(pid) {
        var before = report.diffs.length;
        compareDoc('projects', pid, 'sampled project');
        var project = srcIdx.projects[pid];
        if (!project) {
          report.diffs.push({ collection: 'projects', id: pid, via: 'sampled project', path: '<document>', source: '<missing>', target: tgtIdx.projects[pid] ? 'present' : '<missing>' });
          return;
        }
        ['productOwner', 'scrumMaster'].forEach(function(f) { checkLink('projects', pid, f, 'users'); });
        (project.teamMembers || []).forEach(function(u, i) { checkLink('projects', pid, 'teamMembers.' + i, 'users'); });

        var related = function(coll) {
          return src[coll].filter(function(d) { return refId(d.projectId) === pid; }).concat(
            tgt[coll].filter(function(d) { return refId(d.projectId) === pid && !srcIdx[coll][idOf(d)]; }));
        };
        related('productbacklog').forEach(function(item) {
          var id = idOf(item);
          if (!srcIdx.productbacklog[id]) {
            report.diffs.push({ collection: 'productbacklog', id: id, via: 'project ' + pid, path: '<document>', source: '<missing>', target: 'present' });
            return;
          }
          compareDoc('productbacklog', id, 'project ' + pid);
          checkLink('productbacklog', id, 'projectId', 'projects');
        });
        related('sprints').forEach(function(sprint) {
          var id = idOf(sprint);
          if (!srcIdx.sprints[id]) {
            report.diffs.push({ collection: 'sprints', id: id, via: 'project ' + pid, path: '<document>', source: '<missing>', target: 'present' });
            return;
          }
          compareDoc('sprints', id, 'project ' + pid);
          checkLink('sprints', id, 'projectId', 'projects');
          (sprint.sprintBacklog || []).forEach(function(b, i) { checkLink('sprints', id, 'sprintBacklog.' + i, 'productbacklog', pid); });
        });
        related('tasks').forEach(function(task) {
          var id = idOf(task);
          if (!srcIdx.tasks[id]) {
            report.diffs.push({ collection: 'tasks', id: id, via: 'project ' + pid, path: '<document>', source: '<missing>', target: 'present' });
            return;
          }
          compareDoc('tasks', id, 'project ' + pid);
          checkLink('tasks', id, 'projectId', 'projects');
          checkLink('tasks', id, 'sprintId', 'sprints', pid);       // task -> sprint -> project
          checkLink('tasks', id, 'productBacklogItemId', 'productbacklog', pid);
          checkLink('tasks', id, 'assignedUserId', 'users');
        });
        // Records that migration moved here from another project: the field diff (projectId) is the finding.
        ['productbacklog', 'sprints', 'tasks'].forEach(function(coll) {
          tgt[coll].forEach(function(d) {
            var srcDoc = srcIdx[coll][idOf(d)];
            if (refId(d.projectId) === pid && srcDoc && refId(srcDoc.projectId) !== pid) {
              compareDoc(coll, idOf(d), 'moved into project ' + pid);
            }
          });
        });
        report.sampledProjects.push({ id: pid, name: project.name, diffs: report.diffs.length - before });
      });

      report.ok = report.diffs.length === 0 && COLLECTIONS.every(function(c) {
        return report.collections[c].countsMatch && report.collections[c].checksumsMatch;
      });
      cb(null, report);
    });
  });
}

function printReport(r) {
  var line = function(s) { console.log(s); };
  line('Spot-check: ' + r.source + '  vs  ' + r.target + '\n');
  line('collection      count(src/tgt)  ids   checksum(sha256, src | tgt)');
  COLLECTIONS.forEach(function(c) {
    var x = r.collections[c];
    line((c + '               ').slice(0, 16) + (x.sourceCount + '/' + x.targetCount + '              ').slice(0, 16) +
      (x.countsMatch ? 'ok    ' : 'DIFF  ') + (x.checksumsMatch ? 'ok ' : 'DIFF ') + x.sourceChecksum.slice(0, 12) + ' | ' + x.targetChecksum.slice(0, 12) +
      (x.checksumExcludes ? '  (excl. ' + x.checksumExcludes.join(',') + ')' : ''));
    if (x.missingInTarget.length) { line('    missing in target: ' + x.missingInTarget.join(', ')); }
    if (x.extraInTarget.length) { line('    extra in target:   ' + x.extraInTarget.join(', ')); }
  });
  line('\nSampled projects: ' + r.sampledProjects.length + ', links checked: ' + r.links.checked);
  r.sampledProjects.forEach(function(p) { line('  ' + p.id + '  ' + (p.diffs ? p.diffs + ' diff(s)' : 'ok') + '  ' + p.name); });
  line('\nusers.password: ' + r.passwords.bcryptTransformed + ' bcrypt-transformed (expected, not diffs)' +
    (r.passwords.bcryptVerified ? ', ' + r.passwords.bcryptVerified + ' verified' : '') + ', ' + r.passwords.unchanged + ' unchanged');
  r.passwords.flagged.forEach(function(f) { line('  flag ' + f.id + ': ' + f.reason); });
  r.links.preExistingDangling.forEach(function(l) { line('  pre-existing dangling link (same on both sides): ' + l); });
  if (r.diffs.length) {
    line('\nField diffs (' + r.diffs.length + '):');
    r.diffs.forEach(function(d) {
      line('  ' + d.collection + '/' + d.id + ' ' + d.path + ': ' + JSON.stringify(d.source) + ' -> ' + JSON.stringify(d.target) + '  [' + d.via + ']');
    });
  }
  line('\nResult: ' + (r.ok ? 'PASS (0 field diffs, counts and checksums match)' : 'FAIL'));
}

module.exports = spotCheck;
Object.defineProperty(spotCheck, 'restAdapter', { value: restAdapter });
Object.defineProperty(spotCheck, 'mongoAdapter', { value: mongoAdapter });
Object.defineProperty(spotCheck, 'printReport', { value: printReport });
Object.defineProperty(spotCheck, 'normalize', { value: normalize });

if (require.main === module) {
  (function() {
    var args = process.argv.slice(2);
    var arg = function(name) { var i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
    var env = process.env;
    var insecure = env.GATEWAY_INSECURE === '1';
    if (!env.GATEWAY_URL || !env.GATEWAY_API_KEY || !(env.ATLAS_URI || env.TARGET_GATEWAY_URL)) {
      console.error('Set GATEWAY_URL + GATEWAY_API_KEY (source) and ATLAS_URI or TARGET_GATEWAY_URL + TARGET_GATEWAY_API_KEY (target).');
      process.exit(2);
    }
    var source = restAdapter('gateway ' + url.parse(env.GATEWAY_URL).host, env.GATEWAY_URL, env.GATEWAY_API_KEY, env.GATEWAY_DB || 'ascrum', insecure);
    var target = env.ATLAS_URI ?
      mongoAdapter('atlas db ' + (env.ATLAS_DB || 'ascrum'), env.ATLAS_URI, env.ATLAS_DB || 'ascrum') :
      restAdapter('gateway ' + url.parse(env.TARGET_GATEWAY_URL).host, env.TARGET_GATEWAY_URL, env.TARGET_GATEWAY_API_KEY, env.ATLAS_DB || 'ascrum', insecure);
    spotCheck({
      source: source, target: target,
      sample: parseInt(arg('--sample') || '20', 10),
      seed: arg('--seed'),
      projects: (arg('--projects') || env.SPOT_CHECK_PROJECTS || '').split(',').filter(Boolean),
      verifyBcrypt: args.indexOf('--verify-bcrypt') >= 0
    }, function(err, report) {
      target.close(function() {
        if (err) {
          console.error('Spot-check failed to run: ' + (err.stack || err));
          process.exit(2);
        }
        printReport(report);
        if (arg('--json')) { fs.writeFileSync(arg('--json'), JSON.stringify(report, null, 2) + '\n'); }
        process.exit(report.ok ? 0 : 1);
      });
    });
  }());
}
