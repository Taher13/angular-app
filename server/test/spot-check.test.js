'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runSpotCheck } = require('../scripts/spot-check');

const VALID_BCRYPT = '$2b$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy';
const OTHER_USER_BCRYPT = '$2b$10$7EqJtq98hPqEX7fNZaFWoOhi5E2z6cQ4V6n7qM0m4a8q8q8q8q8q8';

function stubVerifyBcrypt(plaintext, hash) {
  return Promise.resolve(plaintext === 'changeme' && hash === VALID_BCRYPT);
}

function fakeObjectId(hex) {
  return {
    _bsontype: 'ObjectId',
    toHexString: () => hex
  };
}

function makeDataset(projectCount, opts) {
  const o = opts || {};
  const asNativeBson = Boolean(o.asNativeBson);
  const idVal = (hex) => (asNativeBson ? fakeObjectId(hex) : { $oid: hex });

  const userId = '507f1f77bcf86cd799439001';
  const users = [
    {
      _id: idVal(userId),
      email: 'admin@acme.test',
      firstName: 'Admin',
      lastName: 'User',
      password: o.bcryptPasswords ? VALID_BCRYPT : 'changeme',
      admin: true
    }
  ];

  const projects = [];
  const productbacklog = [];
  const sprints = [];
  const tasks = [];

  for (let i = 1; i <= projectCount; i++) {
    const pad = String(i).padStart(4, '0');
    const pid = `507f1f77bcf86cd79943${pad}`;
    const bid = `507f1f77bcf86cd79944${pad}`;
    const sid = `507f1f77bcf86cd79945${pad}`;
    const tid = `507f1f77bcf86cd79946${pad}`;

    projects.push({
      _id: idVal(pid),
      name: `Project ${i}`,
      desc: `Description ${i}`,
      productOwner: userId,
      scrumMaster: userId,
      teamMembers: [userId]
    });
    productbacklog.push({
      _id: idVal(bid),
      name: `Story ${i}`,
      priority: i,
      estimation: 5,
      projectId: pid
    });
    sprints.push({
      _id: idVal(sid),
      name: `Sprint ${i}`,
      capacity: 20,
      projectId: pid,
      sprintBacklog: [bid]
    });
    tasks.push({
      _id: idVal(tid),
      name: `Task ${i}`,
      state: 'TODO',
      estimation: 3,
      remaining: 3,
      projectId: pid,
      sprintId: sid,
      productBacklogItem: bid,
      userId
    });
  }

  return { users, projects, productbacklog, sprints, tasks };
}

function memorySource(name, data) {
  return {
    name,
    async findAll(col) {
      return data[col] || [];
    },
    async close() {}
  };
}

test('runSpotCheck passes on 25 projects (sampling 20) across Extended JSON gateway and native BSON Atlas with bcrypt', async () => {
  const gw = makeDataset(25, { asNativeBson: false, bcryptPasswords: false });
  const atlas = makeDataset(25, { asNativeBson: true, bcryptPasswords: true });

  const report = await runSpotCheck(
    memorySource('gateway', gw),
    memorySource('atlas', atlas),
    { sampleSize: 20, expectBcrypt: true, verifyBcrypt: stubVerifyBcrypt }
  );

  assert.strictEqual(report.passed, true, JSON.stringify(report, null, 2));
  assert.strictEqual(report.projectsSampled, 20);
  assert.strictEqual(report.collections.projects.gatewayCount, 25);
  assert.strictEqual(report.collections.projects.atlasCount, 25);
  assert.strictEqual(report.collections.projects.checksumMatch, true);
  assert.strictEqual(report.collections.users.checksumMatch, true);
  assert.strictEqual(report.linkIntegrityErrors.length, 0);
  assert.strictEqual(report.bcryptErrors.length, 0);
});

test('runSpotCheck detects field-level diff and checksum mismatch on a task', async () => {
  const gw = makeDataset(3);
  const atlas = makeDataset(3, { asNativeBson: true });
  atlas.tasks[1].state = 'DONE';

  const report = await runSpotCheck(
    memorySource('gateway', gw),
    memorySource('atlas', atlas),
    { sampleSize: 20 }
  );

  assert.strictEqual(report.passed, false);
  assert.strictEqual(report.collections.tasks.checksumMatch, false);
  const allDiffs = report.projectComparisons.flatMap((p) => p.diffs);
  assert.ok(allDiffs.some((d) => d.path.endsWith('.state') && d.atlas === 'DONE'));
});

test('runSpotCheck detects broken task -> sprint -> project link on Atlas', async () => {
  const gw = makeDataset(2);
  const atlas = makeDataset(2, { asNativeBson: true });
  // Point task 0 to sprint of project 2
  atlas.tasks[0].sprintId = atlas.sprints[1]._id.toHexString();

  const report = await runSpotCheck(
    memorySource('gateway', gw),
    memorySource('atlas', atlas),
    { sampleSize: 20 }
  );

  assert.strictEqual(report.passed, false);
  assert.ok(
    report.linkIntegrityErrors.some((e) =>
      e.reason.includes('task -> sprint -> project')
    ),
    JSON.stringify(report.linkIntegrityErrors)
  );
});

test('runSpotCheck flags unhashed password when expectBcrypt is enabled', async () => {
  const gw = makeDataset(2);
  const atlas = makeDataset(2, { asNativeBson: true, bcryptPasswords: false });

  const report = await runSpotCheck(
    memorySource('gateway', gw),
    memorySource('atlas', atlas),
    { sampleSize: 20, expectBcrypt: true, verifyBcrypt: stubVerifyBcrypt }
  );

  assert.strictEqual(report.passed, false);
  assert.strictEqual(report.bcryptErrors.length, 1);
});

test('runSpotCheck rejects valid-format bcrypt hash that does not match the gateway password', async () => {
  const gw = makeDataset(2);
  const atlas = makeDataset(2, { asNativeBson: true, bcryptPasswords: true });
  atlas.users[0].password = OTHER_USER_BCRYPT;

  const report = await runSpotCheck(
    memorySource('gateway', gw),
    memorySource('atlas', atlas),
    { sampleSize: 20, expectBcrypt: true, verifyBcrypt: stubVerifyBcrypt }
  );

  assert.strictEqual(report.passed, false);
  assert.strictEqual(report.bcryptErrors.length, 1);
  assert.ok(
    report.bcryptErrors[0].reason.includes('does not match gateway plaintext password')
  );
});
