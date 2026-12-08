#!/usr/bin/env node
'use strict';

/**
 * Compiles client/src/app/**\/*.tpl.html and client/src/common/**\/*.tpl.html
 * into client/dist/templates/app.js and client/dist/templates/common.js in the
 * exact grunt-html2js format expected by client/test/unit/**\/*.spec.js.
 */

const fs = require('fs');
const path = require('path');

const clientRoot = path.resolve(__dirname, '../..');
const outDir = path.join(clientRoot, 'dist', 'templates');

function walkTemplates(dir, baseDir) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkTemplates(full, baseDir));
    } else if (entry.isFile() && entry.name.endsWith('.tpl.html')) {
      const rel = path.relative(baseDir, full).split(path.sep).join('/');
      results.push({ rel, full });
    }
  }
  return results.sort((a, b) => a.rel.localeCompare(b.rel));
}

function buildBundle(moduleName, srcDir, destFile) {
  const files = walkTemplates(srcDir, srcDir);
  const modNames = files.map((f) => JSON.stringify(f.rel));
  const lines = [
    `angular.module(${JSON.stringify(moduleName)}, [${modNames.join(', ')}]);`,
    ''
  ];
  for (const f of files) {
    const content = fs.readFileSync(f.full, 'utf8');
    lines.push(
      `angular.module(${JSON.stringify(f.rel)}, []).run(["$templateCache", function($templateCache) {`,
      `  $templateCache.put(${JSON.stringify(f.rel)},`,
      `    ${JSON.stringify(content)});`,
      '}]);',
      ''
    );
  }
  fs.mkdirSync(path.dirname(destFile), { recursive: true });
  fs.writeFileSync(destFile, lines.join('\n'), 'utf8');
  return files.length;
}

const appCount = buildBundle(
  'templates.app',
  path.join(clientRoot, 'src', 'app'),
  path.join(outDir, 'app.js')
);
const commonCount = buildBundle(
  'templates.common',
  path.join(clientRoot, 'src', 'common'),
  path.join(outDir, 'common.js')
);

console.log(
  `Compiled templates: templates.app (${appCount}), templates.common (${commonCount}) -> ${outDir}`
);
