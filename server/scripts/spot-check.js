#!/usr/bin/env node
'use strict';

/**
 * Post-WS4 data migration spot-check: compares two data sources
 * (stopgap MongoLab gateway vs MongoDB Atlas) across:
 *   1. Per-collection document counts and canonical SHA-256 checksums
 *      for all 5 collections (users, projects, productbacklog, sprints, tasks).
 *   2. Field-by-field comparison of ~20 sampled projects, following
 *      task -> sprint -> project links (plus productbacklog -> project and
 *      project user references).
 *   3. Optional bcrypt password verification on Atlas `users` documents
 *      (because WS4 hashes plaintext passwords with bcrypt).
 *
 * Usage:
 *   GATEWAY_URL=https://... GATEWAY_API_KEY=... ATLAS_URI=mongodb+srv://... \
 *     node server/scripts/spot-check.js [--sample 20] [--db ascrum] [--expect-bcrypt]
 */

const crypto = require('crypto');
const http = require('http');
const https = require('https');
const { URL } = require('url');

const COLLECTIONS = ['users', 'projects', 'productbacklog', 'sprints', 'tasks'];
const BCRYPT_REGEX = /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/;

function loadBcryptVerifier() {
  for (const modName of ['bcrypt', 'bcryptjs']) {
    try {
      const mod = require(modName);
      if (typeof mod.compare === 'function') {
        return (plaintext, hash) => Promise.resolve(mod.compare(plaintext, hash));
      }
      if (typeof mod.compareSync === 'function') {
        return (plaintext, hash) => Promise.resolve(mod.compareSync(plaintext, hash));
      }
    } catch (_) {
      // Try next candidate
    }
  }
  throw new Error(
    'The "bcrypt" or "bcryptjs" npm package is required with --expect-bcrypt to verify Atlas password hashes against gateway plaintext passwords.'
  );
}

/**
 * Normalize MongoDB native ObjectId / Date / Extended JSON into a canonical
 * plain JSON representation so gateway docs and Atlas docs compare identically.
 */
function normalizeValue(val) {
  if (val === null || val === undefined) {
    return val;
  }
  if (Array.isArray(val)) {
    return val.map(normalizeValue);
  }
  if (val instanceof Date) {
    return { $date: val.toISOString() };
  }
  if (typeof val === 'object') {
    // Native MongoDB driver ObjectId (has _bsontype === 'ObjectId' or 'ObjectID')
    if (
      (val._bsontype === 'ObjectId' || val._bsontype === 'ObjectID') &&
      typeof val.toHexString === 'function'
    ) {
      return { $oid: val.toHexString() };
    }
    if (
      Object.keys(val).length === 1 &&
      Object.prototype.hasOwnProperty.call(val, '$oid')
    ) {
      return { $oid: String(val.$oid) };
    }
    const out = {};
    for (const key of Object.keys(val).sort()) {
      if (val[key] !== undefined) {
        out[key] = normalizeValue(val[key]);
      }
    }
    return out;
  }
  return val;
}

function getDocId(doc) {
  const norm = normalizeValue(doc);
  if (norm && norm._id && norm._id.$oid) {
    return norm._id.$oid;
  }
  if (norm && norm._id !== undefined) {
    return String(norm._id);
  }
  return '';
}

function canonicalStringify(val) {
  return JSON.stringify(normalizeValue(val));
}

function stripExcludedFields(doc, excludedFields) {
  const norm = normalizeValue(doc);
  if (!excludedFields || excludedFields.length === 0) {
    return norm;
  }
  const copy = Object.assign({}, norm);
  for (const field of excludedFields) {
    delete copy[field];
  }
  return copy;
}

function computeCollectionChecksum(docs, excludedFields) {
  const sorted = docs
    .map((d) => stripExcludedFields(d, excludedFields))
    .sort((a, b) => getDocId(a).localeCompare(getDocId(b)));
  const hash = crypto.createHash('sha256');
  for (const doc of sorted) {
    hash.update(JSON.stringify(doc));
    hash.update('\n');
  }
  return hash.digest('hex');
}

function diffObjects(a, b, prefix, excludedFields) {
  const diffs = [];
  const normA = stripExcludedFields(a, excludedFields);
  const normB = stripExcludedFields(b, excludedFields);

  function walk(valA, valB, p) {
    if (valA === valB) return;
    if (
      valA === null ||
      valB === null ||
      typeof valA !== 'object' ||
      typeof valB !== 'object' ||
      Array.isArray(valA) !== Array.isArray(valB)
    ) {
      diffs.push({ path: p, gateway: valA, atlas: valB });
      return;
    }
    if (Array.isArray(valA)) {
      const maxLen = Math.max(valA.length, valB.length);
      for (let i = 0; i < maxLen; i++) {
        walk(valA[i], valB[i], `${p}[${i}]`);
      }
      return;
    }
    const keys = new Set([...Object.keys(valA), ...Object.keys(valB)]);
    for (const key of [...keys].sort()) {
      walk(valA[key], valB[key], p ? `${p}.${key}` : key);
    }
  }

  walk(normA, normB, prefix || '');
  return diffs;
}

function indexById(docs) {
  const map = new Map();
  for (const doc of docs) {
    map.set(getDocId(doc), doc);
  }
  return map;
}

/**
 * Deterministic sample of up to `limit` projects (sorted by _id.$oid).
 */
function sampleProjects(projects, limit) {
  const sorted = [...projects].sort((a, b) => getDocId(a).localeCompare(getDocId(b)));
  return sorted.slice(0, limit);
}

/**
 * Stopgap MongoLab REST gateway data source adapter.
 */
function createGatewaySource(opts) {
  const baseUrl = opts.baseUrl.replace(/\/+$/, '');
  const apiKey = opts.apiKey || '';
  const dbName = opts.dbName || 'ascrum';

  function fetchCollection(collection, query) {
    return new Promise((resolve, reject) => {
      const fullUrl = new URL(`${baseUrl}/databases/${dbName}/collections/${collection}`);
      if (apiKey) fullUrl.searchParams.set('apiKey', apiKey);
      if (query) fullUrl.searchParams.set('q', JSON.stringify(query));

      const transport = fullUrl.protocol === 'https:' ? https : http;
      const req = transport.get(fullUrl, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          const cleaned = raw.startsWith(")]}',\n") ? raw.slice(6) : raw;
          if (res.statusCode < 200 || res.statusCode >= 300) {
            return reject(
              new Error(`Gateway GET ${collection} failed (${res.statusCode}): ${cleaned}`)
            );
          }
          try {
            resolve(JSON.parse(cleaned));
          } catch (err) {
            reject(new Error(`Invalid JSON from gateway for ${collection}: ${err.message}`));
          }
        });
      });
      req.on('error', reject);
    });
  }

  return {
    name: 'gateway',
    findAll: (collection) => fetchCollection(collection, {}),
    close: async () => {}
  };
}

/**
 * MongoDB Atlas data source adapter (lazy-requires `mongodb` driver at runtime).
 */
function createAtlasSource(opts) {
  const uri = opts.uri;
  const dbName = opts.dbName || 'ascrum';
  let client = null;
  let db = null;

  async function ensureConnected() {
    if (db) return db;
    let MongoClient;
    try {
      ({ MongoClient } = require('mongodb'));
    } catch (err) {
      throw new Error(
        'The "mongodb" npm package is required to connect to Atlas. Install it in WS3/WS4 before running spot-check against Atlas.'
      );
    }
    client = new MongoClient(uri);
    await client.connect();
    db = client.db(dbName);
    return db;
  }

  return {
    name: 'atlas',
    async findAll(collection) {
      const database = await ensureConnected();
      return database.collection(collection).find({}).toArray();
    },
    async close() {
      if (client) {
        await client.close();
        client = null;
        db = null;
      }
    }
  };
}

/**
 * Core comparison engine: compares counts, checksums, ~20 sampled projects
 * field-by-field, and task -> sprint -> project relational links.
 */
async function runSpotCheck(gatewaySource, atlasSource, options) {
  const opts = options || {};
  const sampleSize = opts.sampleSize || 20;
  const expectBcrypt = Boolean(opts.expectBcrypt);

  const report = {
    passed: true,
    sampleSizeRequested: sampleSize,
    projectsSampled: 0,
    collections: {},
    projectComparisons: [],
    linkIntegrityErrors: [],
    bcryptErrors: []
  };

  const gwData = {};
  const atlasData = {};

  for (const col of COLLECTIONS) {
    const [gwDocs, atlasDocs] = await Promise.all([
      gatewaySource.findAll(col),
      atlasSource.findAll(col)
    ]);
    gwData[col] = gwDocs;
    atlasData[col] = atlasDocs;

    const excluded = col === 'users' && expectBcrypt ? ['password'] : [];
    const gwChecksum = computeCollectionChecksum(gwDocs, excluded);
    const atlasChecksum = computeCollectionChecksum(atlasDocs, excluded);
    const countMatch = gwDocs.length === atlasDocs.length;
    const checksumMatch = gwChecksum === atlasChecksum;

    report.collections[col] = {
      gatewayCount: gwDocs.length,
      atlasCount: atlasDocs.length,
      countMatch,
      gatewayChecksum: gwChecksum,
      atlasChecksum: atlasChecksum,
      checksumMatch,
      excludedFields: excluded
    };

    if (!countMatch || !checksumMatch) {
      report.passed = false;
    }
  }

  // Optional bcrypt validation on Atlas users: verify format AND match against gateway password
  if (expectBcrypt) {
    const verifyBcrypt = opts.verifyBcrypt || loadBcryptVerifier();
    const gwUsersById = indexById(gwData.users);
    for (const user of atlasData.users) {
      const uid = getDocId(user);
      if (typeof user.password !== 'string' || !BCRYPT_REGEX.test(user.password)) {
        report.bcryptErrors.push({
          userId: uid,
          email: user.email,
          reason: 'Atlas user.password is not a valid bcrypt hash'
        });
        continue;
      }
      const gwUser = gwUsersById.get(uid);
      if (!gwUser || typeof gwUser.password !== 'string') {
        report.bcryptErrors.push({
          userId: uid,
          email: user.email,
          reason: 'Cannot verify bcrypt hash: missing matching gateway user password'
        });
        continue;
      }
      const matches = BCRYPT_REGEX.test(gwUser.password)
        ? gwUser.password === user.password
        : await verifyBcrypt(gwUser.password, user.password);
      if (!matches) {
        report.bcryptErrors.push({
          userId: uid,
          email: user.email,
          reason: 'Atlas bcrypt hash does not match gateway plaintext password'
        });
      }
    }
    if (report.bcryptErrors.length > 0) {
      report.passed = false;
    }
  }

  // Index all collections by ID for field-by-field & link-traversal checks
  const gwByCol = {};
  const atlasByCol = {};
  for (const col of COLLECTIONS) {
    gwByCol[col] = indexById(gwData[col]);
    atlasByCol[col] = indexById(atlasData[col]);
  }

  const sampled = sampleProjects(gwData.projects, sampleSize);
  report.projectsSampled = sampled.length;

  for (const gwProject of sampled) {
    const projectId = getDocId(gwProject);
    const atlasProject = atlasByCol.projects.get(projectId);
    const projectDiffs = atlasProject
      ? diffObjects(gwProject, atlasProject, `project[${projectId}]`)
      : [{ path: `project[${projectId}]`, gateway: 'present', atlas: 'MISSING' }];

    // Related sprints for this project
    const gwSprints = gwData.sprints.filter((s) => s.projectId === projectId);
    const atlasSprints = atlasData.sprints.filter((s) => s.projectId === projectId);
    const gwSprintMap = indexById(gwSprints);
    const atlasSprintMap = indexById(atlasSprints);

    const sprintIds = new Set([...gwSprintMap.keys(), ...atlasSprintMap.keys()]);
    const sprintDiffs = [];
    for (const sid of [...sprintIds].sort()) {
      const a = gwSprintMap.get(sid);
      const b = atlasSprintMap.get(sid);
      if (!a || !b) {
        sprintDiffs.push({
          path: `sprint[${sid}]`,
          gateway: a ? 'present' : 'MISSING',
          atlas: b ? 'present' : 'MISSING'
        });
      } else {
        sprintDiffs.push(...diffObjects(a, b, `sprint[${sid}]`));
      }
    }

    // Related productbacklog items for this project
    const gwBacklog = gwData.productbacklog.filter((b) => b.projectId === projectId);
    const atlasBacklog = atlasData.productbacklog.filter((b) => b.projectId === projectId);
    const gwBacklogMap = indexById(gwBacklog);
    const atlasBacklogMap = indexById(atlasBacklog);
    const backlogIds = new Set([...gwBacklogMap.keys(), ...atlasBacklogMap.keys()]);
    const backlogDiffs = [];
    for (const bid of [...backlogIds].sort()) {
      const a = gwBacklogMap.get(bid);
      const b = atlasBacklogMap.get(bid);
      if (!a || !b) {
        backlogDiffs.push({
          path: `productbacklog[${bid}]`,
          gateway: a ? 'present' : 'MISSING',
          atlas: b ? 'present' : 'MISSING'
        });
      } else {
        backlogDiffs.push(...diffObjects(a, b, `productbacklog[${bid}]`));
      }
    }

    // Related tasks via sprintId OR projectId (task -> sprint -> project)
    const gwTasks = gwData.tasks.filter(
      (t) => t.projectId === projectId || gwSprintMap.has(t.sprintId)
    );
    const atlasTasks = atlasData.tasks.filter(
      (t) => t.projectId === projectId || atlasSprintMap.has(t.sprintId)
    );
    const gwTaskMap = indexById(gwTasks);
    const atlasTaskMap = indexById(atlasTasks);
    const taskIds = new Set([...gwTaskMap.keys(), ...atlasTaskMap.keys()]);
    const taskDiffs = [];

    for (const tid of [...taskIds].sort()) {
      const a = gwTaskMap.get(tid);
      const b = atlasTaskMap.get(tid);
      if (!a || !b) {
        taskDiffs.push({
          path: `task[${tid}]`,
          gateway: a ? 'present' : 'MISSING',
          atlas: b ? 'present' : 'MISSING'
        });
      } else {
        taskDiffs.push(...diffObjects(a, b, `task[${tid}]`));
      }

      // Verify task -> sprint -> project link integrity on Atlas
      if (b && b.sprintId) {
        const linkedSprint = atlasByCol.sprints.get(b.sprintId);
        if (!linkedSprint) {
          report.linkIntegrityErrors.push({
            taskId: tid,
            sprintId: b.sprintId,
            projectId,
            reason: 'Atlas task.sprintId does not resolve to an existing sprint'
          });
        } else if (linkedSprint.projectId !== projectId) {
          report.linkIntegrityErrors.push({
            taskId: tid,
            sprintId: b.sprintId,
            expectedProjectId: projectId,
            actualProjectId: linkedSprint.projectId,
            reason: 'Atlas task -> sprint -> project link points to wrong project'
          });
        } else if (b.projectId && b.projectId !== linkedSprint.projectId) {
          report.linkIntegrityErrors.push({
            taskId: tid,
            sprintId: b.sprintId,
            taskProjectId: b.projectId,
            sprintProjectId: linkedSprint.projectId,
            reason: 'Atlas task.projectId disagrees with sprint.projectId'
          });
        }
      }
    }

    // Verify project user references exist in Atlas users
    if (atlasProject) {
      const userRefs = [
        atlasProject.productOwner,
        atlasProject.scrumMaster,
        ...(Array.isArray(atlasProject.teamMembers) ? atlasProject.teamMembers : [])
      ].filter(Boolean);
      for (const uid of userRefs) {
        if (!atlasByCol.users.has(uid)) {
          report.linkIntegrityErrors.push({
            projectId,
            userId: uid,
            reason: 'Atlas project references missing userId'
          });
        }
      }
    }

    const totalDiffs =
      projectDiffs.length + sprintDiffs.length + backlogDiffs.length + taskDiffs.length;
    if (totalDiffs > 0) {
      report.passed = false;
    }

    report.projectComparisons.push({
      projectId,
      name: gwProject.name || null,
      sprintsChecked: sprintIds.size,
      backlogChecked: backlogIds.size,
      tasksChecked: taskIds.size,
      diffs: [...projectDiffs, ...sprintDiffs, ...backlogDiffs, ...taskDiffs]
    });
  }

  if (report.linkIntegrityErrors.length > 0) {
    report.passed = false;
  }

  return report;
}

function parseArgs(argv) {
  const args = {
    sampleSize: Number(process.env.SPOT_CHECK_LIMIT || 20),
    dbName: process.env.DB_NAME || 'ascrum',
    expectBcrypt: process.env.EXPECT_BCRYPT === '1' || process.env.EXPECT_BCRYPT === 'true'
  };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--sample' && argv[i + 1]) {
      args.sampleSize = Number(argv[++i]);
    } else if (argv[i] === '--db' && argv[i + 1]) {
      args.dbName = argv[++i];
    } else if (argv[i] === '--expect-bcrypt') {
      args.expectBcrypt = true;
    }
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv);
  const gatewayUrl = process.env.GATEWAY_URL;
  const atlasUri = process.env.ATLAS_URI;

  if (!gatewayUrl || !atlasUri) {
    console.error(
      'Usage: GATEWAY_URL=<url> [GATEWAY_API_KEY=<key>] ATLAS_URI=<mongodb+srv://...> node server/scripts/spot-check.js [--sample 20] [--db ascrum] [--expect-bcrypt]'
    );
    process.exit(2);
  }

  const gatewaySource = createGatewaySource({
    baseUrl: gatewayUrl,
    apiKey: process.env.GATEWAY_API_KEY || '',
    dbName: args.dbName
  });
  const atlasSource = createAtlasSource({
    uri: atlasUri,
    dbName: args.dbName
  });

  try {
    const report = await runSpotCheck(gatewaySource, atlasSource, {
      sampleSize: args.sampleSize,
      expectBcrypt: args.expectBcrypt
    });
    console.log(JSON.stringify(report, null, 2));
    if (!report.passed) {
      process.exitCode = 1;
    }
  } finally {
    await gatewaySource.close();
    await atlasSource.close();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = {
  COLLECTIONS,
  normalizeValue,
  getDocId,
  canonicalStringify,
  computeCollectionChecksum,
  diffObjects,
  sampleProjects,
  createGatewaySource,
  createAtlasSource,
  runSpotCheck
};
