#!/usr/bin/env node
'use strict';

/**
 * Capture request/response fixture pairs from the stopgap MongoLab gateway.
 *
 * Environment variables:
 *   GATEWAY_URL      Base URL of the stopgap gateway (e.g. https://api.mongolab.com/api/1)
 *   GATEWAY_API_KEY  API key appended as ?apiKey=... (optional if gateway is unauthenticated)
 *   DB_NAME          Database name (default: ascrum)
 *   FIXTURE_OUT      Output JSON path (default: server/test/fixtures/recorded.json)
 *   INCLUDE_WRITES   Set to "1" or "true" to also capture POST -> PUT -> DELETE write cycles
 *                    using synthetic records (cleaned up via DELETE).
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { URL } = require('url');
const {
  COLLECTIONS,
  oidOf,
  buildReadCases,
  buildSyntheticDocument
} = require('./matrix');

const PROTECT_JSON_PREFIX = ")]}',\n";
const REDACTED_PASSWORD = '[REDACTED]';

function redactPasswords(val) {
  if (Array.isArray(val)) {
    return val.map(redactPasswords);
  }
  if (val && typeof val === 'object') {
    const out = {};
    for (const key of Object.keys(val)) {
      if (key === 'password' && typeof val[key] === 'string') {
        out[key] = REDACTED_PASSWORD;
      } else {
        out[key] = redactPasswords(val[key]);
      }
    }
    return out;
  }
  return val;
}

function sanitizeResponse(collection, rawBody, parsedObj) {
  if (collection !== 'users' || parsedObj.isNotFoundSentinel || !parsedObj.parsed) {
    return { rawBody, body: parsedObj.parsed };
  }
  const redactedBody = redactPasswords(parsedObj.parsed);
  const prefix = parsedObj.hadPrefix ? PROTECT_JSON_PREFIX : '';
  return {
    rawBody: prefix + JSON.stringify(redactedBody),
    body: redactedBody
  };
}

function stripProtectJson(raw) {
  if (typeof raw === 'string' && raw.startsWith(PROTECT_JSON_PREFIX)) {
    return { text: raw.slice(PROTECT_JSON_PREFIX.length), hadPrefix: true };
  }
  return { text: raw, hadPrefix: false };
}

function tryParseJson(raw) {
  const { text, hadPrefix } = stripProtectJson(raw);
  if (text === ' null ') {
    return { parsed: ' null ', isNotFoundSentinel: true, hadPrefix };
  }
  try {
    return { parsed: JSON.parse(text), isNotFoundSentinel: false, hadPrefix };
  } catch (e) {
    return { parsed: null, isNotFoundSentinel: false, hadPrefix };
  }
}

function httpRequest(baseUrl, reqPath, query, method, body, extraHeaders) {
  return new Promise((resolve, reject) => {
    const cleanBase = baseUrl.replace(/\/+$/, '');
    const fullUrl = new URL(`${cleanBase}${reqPath}`);
    Object.keys(query || {}).forEach((k) => {
      if (query[k] !== undefined && query[k] !== null) {
        fullUrl.searchParams.set(k, String(query[k]));
      }
    });

    const transport = fullUrl.protocol === 'https:' ? https : http;
    const payload = body !== undefined && body !== null ? JSON.stringify(body) : null;
    const headers = Object.assign({}, extraHeaders || {});
    if (payload !== null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }

    const req = transport.request(
      fullUrl,
      { method, headers },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const rawBody = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode,
            headers: res.headers,
            rawBody
          });
        });
      }
    );

    req.on('error', reject);
    if (payload !== null) {
      req.write(payload);
    }
    req.end();
  });
}

async function captureFixtures(options) {
  const gatewayUrl = options.gatewayUrl;
  if (!gatewayUrl) {
    throw new Error('gatewayUrl (GATEWAY_URL) is required');
  }
  const apiKey = options.apiKey || '';
  const dbName = options.dbName || 'ascrum';
  const includeWrites = Boolean(options.includeWrites);
  const extraHeaders = options.headers || {};

  const withKey = (q) => {
    const out = Object.assign({}, q || {});
    if (apiKey) {
      out.apiKey = apiKey;
    }
    return out;
  };

  // First pass: fetch one sample doc per collection to discover real IDs for linked queries
  const samples = {};
  const context = {};
  for (const collection of COLLECTIONS) {
    const res = await httpRequest(
      gatewayUrl,
      `/databases/${dbName}/collections/${collection}`,
      withKey({ q: JSON.stringify({}) }),
      'GET',
      null,
      extraHeaders
    );
    const { parsed } = tryParseJson(res.rawBody);
    const firstDoc = Array.isArray(parsed) && parsed.length > 0 ? parsed[0] : null;
    samples[collection] = firstDoc;
    if (firstDoc) {
      const id = oidOf(firstDoc);
      if (collection === 'users') context.userId = id;
      if (collection === 'projects') context.projectId = id;
      if (collection === 'productbacklog') context.backlogId = id;
      if (collection === 'sprints') context.sprintId = id;
    }
  }

  const fixtures = [];

  for (const collection of COLLECTIONS) {
    const readCases = buildReadCases(dbName, collection, samples[collection], context);
    for (const c of readCases) {
      const res = await httpRequest(
        gatewayUrl,
        c.path,
        withKey(c.query),
        c.method,
        null,
        extraHeaders
      );
      const parsedObj = tryParseJson(res.rawBody);
      const sanitized = sanitizeResponse(collection, res.rawBody, parsedObj);
      fixtures.push({
        name: c.name,
        collection,
        kind: 'read',
        request: {
          method: c.method,
          path: c.path,
          query: c.query,
          body: null
        },
        response: {
          status: res.status,
          contentType: res.headers['content-type'] || null,
          hadProtectJsonPrefix: parsedObj.hadPrefix,
          isNotFoundSentinel: parsedObj.isNotFoundSentinel,
          rawBody: sanitized.rawBody,
          body: sanitized.body
        }
      });
    }

    if (includeWrites) {
      const tag = String(Date.now());
      const synth = buildSyntheticDocument(collection, tag, context);
      const basePath = `/databases/${dbName}/collections/${collection}`;

      // POST (create)
      const postRes = await httpRequest(
        gatewayUrl,
        basePath,
        withKey({}),
        'POST',
        synth.create,
        extraHeaders
      );
      const postParsed = tryParseJson(postRes.rawBody);
      const postSanitized = sanitizeResponse(collection, postRes.rawBody, postParsed);
      fixtures.push({
        name: `${collection}: POST create`,
        collection,
        kind: 'write-create',
        request: {
          method: 'POST',
          path: basePath,
          query: {},
          body: synth.create
        },
        response: {
          status: postRes.status,
          contentType: postRes.headers['content-type'] || null,
          hadProtectJsonPrefix: postParsed.hadPrefix,
          isNotFoundSentinel: postParsed.isNotFoundSentinel,
          rawBody: postSanitized.rawBody,
          body: postSanitized.body
        }
      });

      const createdId = oidOf(postParsed.parsed);
      if (createdId) {
        // PUT (update, body without _id)
        const putRes = await httpRequest(
          gatewayUrl,
          `${basePath}/${createdId}`,
          withKey({}),
          'PUT',
          synth.update,
          extraHeaders
        );
        const putParsed = tryParseJson(putRes.rawBody);
        const putSanitized = sanitizeResponse(collection, putRes.rawBody, putParsed);
        fixtures.push({
          name: `${collection}: PUT update`,
          collection,
          kind: 'write-update',
          request: {
            method: 'PUT',
            path: `${basePath}/${createdId}`,
            query: {},
            body: synth.update
          },
          response: {
            status: putRes.status,
            contentType: putRes.headers['content-type'] || null,
            hadProtectJsonPrefix: putParsed.hadPrefix,
            isNotFoundSentinel: putParsed.isNotFoundSentinel,
            rawBody: putSanitized.rawBody,
            body: putSanitized.body
          }
        });

        // DELETE (cleanup)
        const delRes = await httpRequest(
          gatewayUrl,
          `${basePath}/${createdId}`,
          withKey({}),
          'DELETE',
          null,
          extraHeaders
        );
        const delParsed = tryParseJson(delRes.rawBody);
        const delSanitized = sanitizeResponse(collection, delRes.rawBody, delParsed);
        fixtures.push({
          name: `${collection}: DELETE remove`,
          collection,
          kind: 'write-delete',
          request: {
            method: 'DELETE',
            path: `${basePath}/${createdId}`,
            query: {},
            body: null
          },
          response: {
            status: delRes.status,
            contentType: delRes.headers['content-type'] || null,
            hadProtectJsonPrefix: delParsed.hadPrefix,
            isNotFoundSentinel: delParsed.isNotFoundSentinel,
            rawBody: delSanitized.rawBody,
            body: delSanitized.body
          }
        });
      }
    }
  }

  return {
    schemaVersion: 1,
    capturedAt: new Date().toISOString(),
    dbName,
    sourceUrl: gatewayUrl,
    includeWrites,
    fixtures
  };
}

async function main() {
  const gatewayUrl = process.env.GATEWAY_URL;
  if (!gatewayUrl) {
    console.error('Error: GATEWAY_URL environment variable is required.');
    process.exit(2);
  }
  const apiKey = process.env.GATEWAY_API_KEY || '';
  const dbName = process.env.DB_NAME || 'ascrum';
  const includeWrites =
    process.env.INCLUDE_WRITES === '1' || process.env.INCLUDE_WRITES === 'true';
  const outFile =
    process.env.FIXTURE_OUT || path.join(__dirname, 'recorded.json');

  const bundle = await captureFixtures({
    gatewayUrl,
    apiKey,
    dbName,
    includeWrites
  });

  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify(bundle, null, 2) + '\n', {
    encoding: 'utf8',
    mode: 0o600
  });
  fs.chmodSync(outFile, 0o600);
  console.log(
    `Captured ${bundle.fixtures.length} fixture(s) from ${gatewayUrl} -> ${outFile}`
  );
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = {
  captureFixtures,
  httpRequest,
  stripProtectJson,
  tryParseJson,
  redactPasswords,
  PROTECT_JSON_PREFIX,
  REDACTED_PASSWORD
};
