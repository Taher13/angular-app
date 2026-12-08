'use strict';

/**
 * Declarative matrix of collections and verb/query-param combinations
 * emitted by client/vendor/mongolab/mongolab-resource.js and
 * client/src/common/resources/*.js (plus server/lib/mongo-strategy.js).
 */

const COLLECTIONS = ['users', 'projects', 'productbacklog', 'sprints', 'tasks'];

const MISSING_OID = '000000000000000000000000';

function oidOf(doc) {
  if (!doc || !doc._id) {
    return null;
  }
  return typeof doc._id === 'object' && doc._id.$oid ? doc._id.$oid : String(doc._id);
}

/**
 * Build the read-only request cases for a collection given a sample document
 * (if any) already present in that collection.
 */
function buildReadCases(dbName, collection, sampleDoc, context) {
  const basePath = `/databases/${dbName}/collections/${collection}`;
  const sampleId = oidOf(sampleDoc);
  const cases = [
    {
      name: `${collection}: GET all (q={})`,
      collection,
      method: 'GET',
      path: basePath,
      query: { q: JSON.stringify({}) },
      expectArray: true
    },
    {
      name: `${collection}: GET by missing id (not-found sentinel)`,
      collection,
      method: 'GET',
      path: `${basePath}/${MISSING_OID}`,
      query: {},
      expectNotFound: true
    }
  ];

  if (sampleId) {
    cases.push({
      name: `${collection}: GET by id`,
      collection,
      method: 'GET',
      path: `${basePath}/${sampleId}`,
      query: {},
      expectArray: false
    });
  }

  switch (collection) {
    case 'users': {
      const email = (sampleDoc && sampleDoc.email) || 'admin@abc.com';
      cases.push({
        name: 'users: GET by email (uniqueEmail / findByEmail)',
        collection,
        method: 'GET',
        path: basePath,
        query: { q: JSON.stringify({ email }) },
        expectArray: true
      });
      if (sampleId) {
        cases.push({
          name: 'users: GET by ids ($in $oid)',
          collection,
          method: 'GET',
          path: basePath,
          query: { q: JSON.stringify({ _id: { $in: [{ $oid: sampleId }] } }) },
          expectArray: true
        });
      }
      break;
    }
    case 'projects': {
      // Projects.all() and Projects.forUser() both emit q={}
      break;
    }
    case 'productbacklog': {
      const projectId =
        (sampleDoc && sampleDoc.projectId) ||
        (context && context.projectId) ||
        MISSING_OID;
      cases.push({
        name: 'productbacklog: GET forProject',
        collection,
        method: 'GET',
        path: basePath,
        query: { q: JSON.stringify({ projectId }) },
        expectArray: true
      });
      if (sampleId) {
        cases.push({
          name: 'productbacklog: GET by ids ($in $oid)',
          collection,
          method: 'GET',
          path: basePath,
          query: { q: JSON.stringify({ _id: { $in: [{ $oid: sampleId }] } }) },
          expectArray: true
        });
      }
      break;
    }
    case 'sprints': {
      const projectId =
        (sampleDoc && sampleDoc.projectId) ||
        (context && context.projectId) ||
        MISSING_OID;
      cases.push({
        name: 'sprints: GET forProject',
        collection,
        method: 'GET',
        path: basePath,
        query: { q: JSON.stringify({ projectId }) },
        expectArray: true
      });
      break;
    }
    case 'tasks': {
      const projectId =
        (sampleDoc && sampleDoc.projectId) ||
        (context && context.projectId) ||
        MISSING_OID;
      const sprintId =
        (sampleDoc && sampleDoc.sprintId) ||
        (context && context.sprintId) ||
        MISSING_OID;
      const productBacklogItem =
        (sampleDoc && sampleDoc.productBacklogItem) ||
        (context && context.backlogId) ||
        MISSING_OID;
      const userId =
        (sampleDoc && sampleDoc.userId) ||
        (context && context.userId) ||
        MISSING_OID;

      cases.push(
        {
          name: 'tasks: GET forProject',
          collection,
          method: 'GET',
          path: basePath,
          query: { q: JSON.stringify({ projectId }) },
          expectArray: true
        },
        {
          name: 'tasks: GET forSprint',
          collection,
          method: 'GET',
          path: basePath,
          query: { q: JSON.stringify({ sprintId }) },
          expectArray: true
        },
        {
          name: 'tasks: GET forProductBacklogItem',
          collection,
          method: 'GET',
          path: basePath,
          query: { q: JSON.stringify({ productBacklogItem }) },
          expectArray: true
        },
        {
          name: 'tasks: GET forUser',
          collection,
          method: 'GET',
          path: basePath,
          query: { q: JSON.stringify({ userId }) },
          expectArray: true
        }
      );
      break;
    }
    default:
      break;
  }

  return cases;
}

/**
 * Synthetic payloads for safe POST -> PUT -> DELETE write-cycle capture.
 * PUT omits _id to match mongolabResource.prototype.$update.
 */
function buildSyntheticDocument(collection, tag, context) {
  const projectId = (context && context.projectId) || MISSING_OID;
  const sprintId = (context && context.sprintId) || MISSING_OID;
  const backlogId = (context && context.backlogId) || MISSING_OID;
  const userId = (context && context.userId) || MISSING_OID;

  switch (collection) {
    case 'users':
      return {
        create: {
          email: `fixture-${tag}@example.test`,
          firstName: 'Fixture',
          lastName: 'User',
          password: 'fixture-password',
          admin: false
        },
        update: {
          email: `fixture-${tag}@example.test`,
          firstName: 'FixtureUpdated',
          lastName: 'User',
          password: 'fixture-password',
          admin: false
        }
      };
    case 'projects':
      return {
        create: {
          name: `Fixture Project ${tag}`,
          desc: 'Characterization fixture',
          productOwner: userId,
          scrumMaster: userId,
          teamMembers: [userId]
        },
        update: {
          name: `Fixture Project ${tag} Updated`,
          desc: 'Characterization fixture updated',
          productOwner: userId,
          scrumMaster: userId,
          teamMembers: [userId]
        }
      };
    case 'productbacklog':
      return {
        create: {
          name: `Fixture Story ${tag}`,
          desc: 'Characterization backlog item',
          priority: 1,
          estimation: 3,
          projectId
        },
        update: {
          name: `Fixture Story ${tag} Updated`,
          desc: 'Characterization backlog item updated',
          priority: 2,
          estimation: 5,
          projectId
        }
      };
    case 'sprints':
      return {
        create: {
          name: `Fixture Sprint ${tag}`,
          capacity: 20,
          start: '2026-01-01',
          end: '2026-01-14',
          projectId,
          sprintBacklog: [backlogId]
        },
        update: {
          name: `Fixture Sprint ${tag} Updated`,
          capacity: 25,
          start: '2026-01-01',
          end: '2026-01-14',
          projectId,
          sprintBacklog: [backlogId]
        }
      };
    case 'tasks':
      return {
        create: {
          name: `Fixture Task ${tag}`,
          desc: 'Characterization task',
          estimation: 2,
          remaining: 2,
          state: 'TODO',
          projectId,
          sprintId,
          productBacklogItem: backlogId,
          userId
        },
        update: {
          name: `Fixture Task ${tag} Updated`,
          desc: 'Characterization task updated',
          estimation: 2,
          remaining: 1,
          state: 'IN_DEV',
          projectId,
          sprintId,
          productBacklogItem: backlogId,
          userId
        }
      };
    default:
      throw new Error(`Unknown collection: ${collection}`);
  }
}

module.exports = {
  COLLECTIONS,
  MISSING_OID,
  oidOf,
  buildReadCases,
  buildSyntheticDocument
};
