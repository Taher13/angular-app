#!/usr/bin/env node
'use strict';

/**
 * Replay recorded gateway fixtures against a candidate implementation
 * and assert HTTP status, body parity, and MongoLab Extended JSON ($oid) shape.
 *
 * Environment variables:
 *   CANDIDATE_URL         Base URL of candidate backend (e.g. http://localhost:3000)
 *   CANDIDATE_API_KEY     Optional apiKey query param (when hitting a gateway directly)
 *   CANDIDATE_COOKIE      Optional Cookie header (when hitting Express with session auth)
 *   CANDIDATE_XSRF_TOKEN  Optional X-XSRF-TOKEN header (for Express write requests)
 *   FIXTURE_FILE          Path to fixture JSON (default: server/test/fixtures/recorded.json)
 *   REPLAY_MODE           "exact" (default) or "shape" (allows newly generated $oid on writes)
 *   EXPECT_PROTECT_JSON   Set to "1" to assert )]}',\n prefix on JSON responses
 */

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { httpRequest, tryParseJson, redactPasswords } = require('./capture');

const OID_REGEX = /^[0-9a-fA-F]{24}$/;

function assertOidObject(val, label) {
  assert.ok(
    val && typeof val === 'object' && !Array.isArray(val),
    `${label}: expected { $oid } object, got ${JSON.stringify(val)}`
  );
  const keys = Object.keys(val);
  assert.deepStrictEqual(
    keys,
    ['$oid'],
    `${label}: expected exact key ["$oid"], got ${JSON.stringify(keys)}`
  );
  assert.strictEqual(
    typeof val.$oid,
    'string',
    `${label}: expected $oid to be string, got ${typeof val.$oid}`
  );
  assert.ok(
    OID_REGEX.test(val.$oid),
    `${label}: expected 24-hex $oid, got "${val.$oid}"`
  );
}

/**
 * Recursively verify that wherever expected has { $oid: "..." }, actual also
 * has a valid { $oid: "<24-hex>" } object (never a bare string or missing key).
 */
function assertOidShapeParity(actual, expected, pathLabel) {
  if (expected === null || expected === undefined) {
    return;
  }
  if (Array.isArray(expected)) {
    assert.ok(
      Array.isArray(actual),
      `${pathLabel}: expected array, got ${typeof actual}`
    );
    for (let i = 0; i < Math.min(expected.length, actual.length); i++) {
      assertOidShapeParity(actual[i], expected[i], `${pathLabel}[${i}]`);
    }
    return;
  }
  if (typeof expected === 'object') {
    if (
      Object.keys(expected).length === 1 &&
      Object.prototype.hasOwnProperty.call(expected, '$oid')
    ) {
      assertOidObject(actual, pathLabel);
      return;
    }
    assert.ok(
      actual && typeof actual === 'object' && !Array.isArray(actual),
      `${pathLabel}: expected object, got ${JSON.stringify(actual)}`
    );
    if (Object.prototype.hasOwnProperty.call(expected, '_id')) {
      assertOidShapeParity(actual._id, expected._id, `${pathLabel}._id`);
    }
    for (const key of Object.keys(expected)) {
      if (key === '_id') continue;
      if (Object.prototype.hasOwnProperty.call(actual, key)) {
        assertOidShapeParity(actual[key], expected[key], `${pathLabel}.${key}`);
      }
    }
  }
}

/**
 * Strip _id.$oid values so write-cycle comparisons can ignore server-generated IDs
 * while still verifying every other field and that _id.$oid has valid shape.
 */
function normalizeDynamicOids(val) {
  if (Array.isArray(val)) {
    return val.map(normalizeDynamicOids);
  }
  if (val && typeof val === 'object') {
    if (
      Object.keys(val).length === 1 &&
      Object.prototype.hasOwnProperty.call(val, '$oid')
    ) {
      return { $oid: '<OID>' };
    }
    const out = {};
    for (const key of Object.keys(val).sort()) {
      out[key] = normalizeDynamicOids(val[key]);
    }
    return out;
  }
  return val;
}

function assertFixtureMatch(fixture, actualRes, options) {
  const label = fixture.name || `${fixture.request.method} ${fixture.request.path}`;
  const mode = (options && options.mode) || 'exact';
  const expectProtectJson = Boolean(options && options.expectProtectJson);

  // 1. Status code
  assert.strictEqual(
    actualRes.status,
    fixture.response.status,
    `${label}: status mismatch (expected ${fixture.response.status}, got ${actualRes.status})`
  );

  const actualParsed = tryParseJson(actualRes.rawBody);

  // 2. Optional protectJSON prefix assertion (when replaying against Express)
  if (expectProtectJson && fixture.response.status !== 204) {
    assert.strictEqual(
      actualParsed.hadPrefix,
      true,
      `${label}: expected )]}',\\n JSON hijacking protection prefix`
    );
  }

  // 3. MongoLab " null " not-found sentinel
  if (fixture.response.isNotFoundSentinel) {
    assert.strictEqual(
      actualParsed.isNotFoundSentinel,
      true,
      `${label}: expected MongoLab not-found sentinel " null ", got ${JSON.stringify(actualRes.rawBody)}`
    );
    return;
  }

  // 4. $oid Extended JSON shape parity
  assertOidShapeParity(actualParsed.parsed, fixture.response.body, `${label} body`);

  // Redact user passwords on candidate responses when comparing against redacted fixtures
  const comparableActual =
    fixture.collection === 'users'
      ? redactPasswords(actualParsed.parsed)
      : actualParsed.parsed;

  // 5. Body parity
  if (mode === 'shape' || fixture.kind === 'write-create' || fixture.kind === 'write-update' || fixture.kind === 'write-delete') {
    assert.deepStrictEqual(
      normalizeDynamicOids(comparableActual),
      normalizeDynamicOids(fixture.response.body),
      `${label}: normalized body mismatch`
    );
  } else {
    assert.deepStrictEqual(
      comparableActual,
      fixture.response.body,
      `${label}: body mismatch`
    );
  }
}

async function replayFixtures(bundle, options) {
  const candidateUrl = options.candidateUrl;
  if (!candidateUrl) {
    throw new Error('candidateUrl (CANDIDATE_URL) is required');
  }
  const apiKey = options.apiKey || '';
  const extraHeaders = Object.assign({}, options.headers || {});
  if (options.cookie) {
    extraHeaders.Cookie = options.cookie;
  }
  if (options.xsrfToken) {
    extraHeaders['X-XSRF-TOKEN'] = options.xsrfToken;
  }

  const results = [];
  // Track dynamically created IDs per collection so PUT/DELETE in a write cycle
  // target the document just created on the candidate.
  const createdIdsByCollection = {};

  for (const fixture of bundle.fixtures) {
    let reqPath = fixture.request.path;
    if (
      (fixture.kind === 'write-update' || fixture.kind === 'write-delete') &&
      createdIdsByCollection[fixture.collection]
    ) {
      const parts = reqPath.split('/');
      parts[parts.length - 1] = createdIdsByCollection[fixture.collection];
      reqPath = parts.join('/');
    }

    const query = Object.assign({}, fixture.request.query || {});
    if (apiKey) {
      query.apiKey = apiKey;
    }

    const actualRes = await httpRequest(
      candidateUrl,
      reqPath,
      query,
      fixture.request.method,
      fixture.request.body,
      extraHeaders
    );

    if (fixture.kind === 'write-create') {
      const parsed = tryParseJson(actualRes.rawBody).parsed;
      const createdId =
        parsed && parsed._id
          ? typeof parsed._id === 'object'
            ? parsed._id.$oid
            : String(parsed._id)
          : null;
      if (createdId) {
        createdIdsByCollection[fixture.collection] = createdId;
      }
    }

    try {
      assertFixtureMatch(fixture, actualRes, options);
      results.push({ name: fixture.name, passed: true });
    } catch (err) {
      results.push({ name: fixture.name, passed: false, error: err.message });
    }
  }

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed);
  return { total: results.length, passed, failed, results };
}

async function main() {
  const candidateUrl = process.env.CANDIDATE_URL;
  if (!candidateUrl) {
    console.error('Error: CANDIDATE_URL environment variable is required.');
    process.exit(2);
  }
  const fixtureFile =
    process.env.FIXTURE_FILE || path.join(__dirname, 'recorded.json');
  const bundle = JSON.parse(fs.readFileSync(fixtureFile, 'utf8'));

  const summary = await replayFixtures(bundle, {
    candidateUrl,
    apiKey: process.env.CANDIDATE_API_KEY || '',
    cookie: process.env.CANDIDATE_COOKIE || '',
    xsrfToken: process.env.CANDIDATE_XSRF_TOKEN || '',
    mode: process.env.REPLAY_MODE || 'exact',
    expectProtectJson:
      process.env.EXPECT_PROTECT_JSON === '1' ||
      process.env.EXPECT_PROTECT_JSON === 'true'
  });

  for (const r of summary.results) {
    if (r.passed) {
      console.log(`PASS  ${r.name}`);
    } else {
      console.error(`FAIL  ${r.name}\n      ${r.error}`);
    }
  }
  console.log(`\nReplay summary: ${summary.passed}/${summary.total} passed`);
  if (summary.failed.length > 0) {
    process.exit(1);
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = {
  replayFixtures,
  assertFixtureMatch,
  assertOidObject,
  assertOidShapeParity,
  normalizeDynamicOids
};
