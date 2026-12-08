'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const crypto = require('crypto');
const { URL } = require('url');
const { captureFixtures } = require('./capture');
const { replayFixtures } = require('./replay');

function makeOid() {
  return crypto.randomBytes(12).toString('hex');
}

function createSeedStore() {
  const userId = '507f1f77bcf86cd799439011';
  const projectId = '507f1f77bcf86cd799439012';
  const backlogId = '507f1f77bcf86cd799439013';
  const sprintId = '507f1f77bcf86cd799439014';
  const taskId = '507f1f77bcf86cd799439015';

  return {
    users: [
      {
        _id: { $oid: userId },
        email: 'admin@abc.com',
        firstName: 'Admin',
        lastName: 'User',
        password: 'changeme',
        admin: true
      }
    ],
    projects: [
      {
        _id: { $oid: projectId },
        name: 'Alpha Project',
        desc: 'Sample SCRUM project',
        productOwner: userId,
        scrumMaster: userId,
        teamMembers: [userId]
      }
    ],
    productbacklog: [
      {
        _id: { $oid: backlogId },
        name: 'User story 1',
        desc: 'As a user...',
        priority: 1,
        estimation: 5,
        projectId
      }
    ],
    sprints: [
      {
        _id: { $oid: sprintId },
        name: 'Sprint 1',
        capacity: 40,
        start: '2026-01-01',
        end: '2026-01-14',
        projectId,
        sprintBacklog: [backlogId]
      }
    ],
    tasks: [
      {
        _id: { $oid: taskId },
        name: 'Implement login',
        desc: 'Task details',
        estimation: 4,
        remaining: 2,
        state: 'IN_DEV',
        projectId,
        sprintId,
        productBacklogItem: backlogId,
        userId
      }
    ]
  };
}

function matchesQuery(doc, query) {
  if (!query || Object.keys(query).length === 0) {
    return true;
  }
  for (const key of Object.keys(query)) {
    const cond = query[key];
    if (key === '_id' && cond && Array.isArray(cond.$in)) {
      const wanted = cond.$in.map((v) => (v && v.$oid ? v.$oid : String(v)));
      const actual = doc._id && doc._id.$oid ? doc._id.$oid : String(doc._id);
      if (!wanted.includes(actual)) return false;
    } else if (doc[key] !== cond) {
      return false;
    }
  }
  return true;
}

/**
 * In-process mock MongoLab gateway for self-testing capture & replay.
 * Optional `quirks` object allows simulating non-compliant candidates.
 */
function startMockGateway(store, quirks) {
  const qOpts = quirks || {};
  const server = http.createServer((req, res) => {
    const parsedUrl = new URL(req.url, 'http://localhost');
    const apiKey = parsedUrl.searchParams.get('apiKey');
    if (qOpts.requireApiKey && apiKey !== qOpts.requireApiKey) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'Invalid API key' }));
      return;
    }

    const match = parsedUrl.pathname.match(
      /^\/api\/1\/databases\/([^/]+)\/collections\/([^/]+)(?:\/([^/]+))?$/
    );
    if (!match) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'Not found' }));
      return;
    }

    const collection = match[2];
    const id = match[3] || null;
    const docs = store[collection] || (store[collection] = []);

    const formatDoc = (doc) => {
      if (qOpts.bareStringId && doc && doc._id && doc._id.$oid) {
        return Object.assign({}, doc, { _id: doc._id.$oid });
      }
      return doc;
    };

    const sendJson = (status, body) => {
      const prefix = qOpts.protectJson ? ")]}',\n" : '';
      res.writeHead(status, { 'Content-Type': 'application/json' });
      if (typeof body === 'string') {
        res.end(prefix + body);
      } else {
        res.end(prefix + JSON.stringify(body));
      }
    };

    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const body = rawBody ? JSON.parse(rawBody) : null;

      if (req.method === 'GET' && !id) {
        const filterStr = parsedUrl.searchParams.get('q');
        const filter = filterStr ? JSON.parse(filterStr) : {};
        const matched = docs.filter((d) => matchesQuery(d, filter)).map(formatDoc);
        return sendJson(200, matched);
      }

      if (req.method === 'GET' && id) {
        const found = docs.find((d) => d._id.$oid === id);
        if (!found) {
          if (qOpts.http404OnMissing) {
            return sendJson(404, { message: 'Document not found' });
          }
          return sendJson(200, ' null ');
        }
        return sendJson(200, formatDoc(found));
      }

      if (req.method === 'POST' && !id) {
        const created = Object.assign({ _id: { $oid: makeOid() } }, body);
        docs.push(created);
        return sendJson(200, formatDoc(created));
      }

      if (req.method === 'PUT' && id) {
        const idx = docs.findIndex((d) => d._id.$oid === id);
        if (idx === -1) {
          return sendJson(200, ' null ');
        }
        const updated = Object.assign({ _id: { $oid: id } }, body);
        docs[idx] = updated;
        return sendJson(200, formatDoc(updated));
      }

      if (req.method === 'DELETE' && id) {
        const idx = docs.findIndex((d) => d._id.$oid === id);
        if (idx === -1) {
          return sendJson(200, ' null ');
        }
        const removed = docs.splice(idx, 1)[0];
        return sendJson(200, formatDoc(removed));
      }

      return sendJson(405, { message: 'Method not allowed' });
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${port}/api/1`,
        close: () => new Promise((r) => server.close(r))
      });
    });
  });
}

test('captureFixtures records all 5 collections and write cycles, and replayFixtures passes on compliant candidate', async () => {
  const gateway = await startMockGateway(createSeedStore(), { requireApiKey: 'test-key' });
  const candidate = await startMockGateway(createSeedStore(), { requireApiKey: 'cand-key' });

  try {
    const bundle = await captureFixtures({
      gatewayUrl: gateway.baseUrl,
      apiKey: 'test-key',
      dbName: 'ascrum',
      includeWrites: true
    });

    // All 5 collections covered with reads + POST/PUT/DELETE writes
    const collectionsSeen = new Set(bundle.fixtures.map((f) => f.collection));
    assert.deepStrictEqual(
      [...collectionsSeen].sort(),
      ['productbacklog', 'projects', 'sprints', 'tasks', 'users']
    );
    const methodsSeen = new Set(bundle.fixtures.map((f) => f.request.method));
    assert.deepStrictEqual([...methodsSeen].sort(), ['DELETE', 'GET', 'POST', 'PUT']);

    // Captured user responses must redact plaintext passwords
    const userReadFixtures = bundle.fixtures.filter(
      (f) => f.collection === 'users' && f.kind === 'read' && !f.response.isNotFoundSentinel
    );
    assert.ok(userReadFixtures.length > 0);
    for (const f of userReadFixtures) {
      assert.strictEqual(
        f.response.rawBody.includes('changeme'),
        false,
        `Plaintext password leaked in fixture ${f.name}`
      );
    }

    const summary = await replayFixtures(bundle, {
      candidateUrl: candidate.baseUrl,
      apiKey: 'cand-key',
      mode: 'exact'
    });
    assert.strictEqual(summary.failed.length, 0, JSON.stringify(summary.failed, null, 2));
    assert.strictEqual(summary.passed, bundle.fixtures.length);
  } finally {
    await gateway.close();
    await candidate.close();
  }
});

test('replayFixtures rejects candidate that returns bare string _id and still cleans up created records', async () => {
  const gateway = await startMockGateway(createSeedStore());
  const badStore = createSeedStore();
  const initialCounts = Object.fromEntries(
    Object.entries(badStore).map(([k, v]) => [k, v.length])
  );
  const badCandidate = await startMockGateway(badStore, { bareStringId: true });

  try {
    const bundle = await captureFixtures({
      gatewayUrl: gateway.baseUrl,
      dbName: 'ascrum',
      includeWrites: true
    });
    const summary = await replayFixtures(bundle, {
      candidateUrl: badCandidate.baseUrl,
      mode: 'shape'
    });
    assert.ok(summary.failed.length > 0, 'Expected failures for bare string _id');
    assert.ok(
      summary.failed.some((f) => f.error.includes('expected { $oid } object')),
      `Expected $oid shape error, got: ${JSON.stringify(summary.failed)}`
    );
    // Verify write-cycle DELETE cleaned up every synthetic record despite bare string _id
    for (const [col, count] of Object.entries(initialCounts)) {
      assert.strictEqual(
        badStore[col].length,
        count,
        `Synthetic record leaked in ${col} on candidate`
      );
    }
  } finally {
    await gateway.close();
    await badCandidate.close();
  }
});

test('replayFixtures detects missing-id status mismatch (404 vs MongoLab 200 " null ")', async () => {
  const gateway = await startMockGateway(createSeedStore());
  const badCandidate = await startMockGateway(createSeedStore(), { http404OnMissing: true });

  try {
    const bundle = await captureFixtures({
      gatewayUrl: gateway.baseUrl,
      dbName: 'ascrum',
      includeWrites: false
    });
    const summary = await replayFixtures(bundle, {
      candidateUrl: badCandidate.baseUrl,
      mode: 'exact'
    });
    const missingFailures = summary.failed.filter((f) =>
      f.name.includes('missing id')
    );
    assert.strictEqual(missingFailures.length, 5);
  } finally {
    await gateway.close();
    await badCandidate.close();
  }
});

test('replayFixtures validates protectJSON prefix when expectProtectJson is enabled', async () => {
  const gateway = await startMockGateway(createSeedStore());
  const expressLike = await startMockGateway(createSeedStore(), { protectJson: true });

  try {
    const bundle = await captureFixtures({
      gatewayUrl: gateway.baseUrl,
      dbName: 'ascrum',
      includeWrites: false
    });
    const summary = await replayFixtures(bundle, {
      candidateUrl: expressLike.baseUrl,
      mode: 'exact',
      expectProtectJson: true
    });
    assert.strictEqual(summary.failed.length, 0, JSON.stringify(summary.failed, null, 2));
  } finally {
    await gateway.close();
    await expressLike.close();
  }
});
