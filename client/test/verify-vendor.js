/*global require, process, console, __dirname */
// WS1 baseline pin: asserts client/vendor/ (and the test-only angular-mocks) still match the
// inventory in MIGRATION.md ("Verified Working-Copy Vendor Inventory") by version banner and
// SHA-256. Run from client/: node test/verify-vendor.js   (exit 1 on any drift)

var crypto = require('crypto');
var fs = require('fs');
var path = require('path');

var ROOT = path.join(__dirname, '..');
var PINS = [
  { file: 'vendor/angular/angular.js', banner: /@license AngularJS v1\.2\.0-rc\.3\b/, sha256: '9c7d31ef2899b7e3a7eb82c7e6825c0027cac94f9771553bd0ddf9808f5a186a' },
  { file: 'vendor/angular/angular-route.js', banner: /@license AngularJS v1\.2\.0-rc\.3\b/, sha256: '027c7011f936fb12836a3780c7100ff3666425abb3287df9237b1102c46daf8b' },
  { file: 'vendor/jquery/jquery.js', banner: /jQuery JavaScript Library v1\.8\.2\b/, sha256: 'b159e085017aabd783cbccc864de47373696dad2667e944b708b089a3c8162e7' },
  { file: 'vendor/angular-ui/bootstrap/ui-bootstrap-custom-0.1.0-SNAPSHOT.js', banner: /angular\.module\(["']ui\.bootstrap["']/, sha256: '24acf5c3a65213ab449c65147a5baf09822857af8bda2b5fb06e0339ce0abcba' },
  { file: 'vendor/mongolab/mongolab-resource.js', banner: /factory\('mongolabResource'/, sha256: 'ff0664295d2b05f02aeddf1037139645651d9ad7d56c2bf0533b6488e1fae29f' },
  // Known skew: mocks are 1.1.4 while the runtime is 1.2.0-rc.3 (MIGRATION.md); the green Karma
  // baseline was recorded with exactly this combination.
  { file: 'test/vendor/angular/angular-mocks.js', banner: /@license AngularJS v1\.1\.4\b/, sha256: '539bdef9916fbbecdf21ebdac682c486476b1a298ae5de9b58616400ac8ab189' }
];
var BOOTSTRAP_LESS = { dir: 'vendor/bootstrap', count: 38, banner: /Bootstrap Responsive v2\.1\.1/, sha256: '65eb9ae3c3710fd22e65e34b822de4d0ef89e8a7dd7b462a716c45be8c495064' };

var failures = [];
var sha = function(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); };

PINS.forEach(function(pin) {
  var p = path.join(ROOT, pin.file);
  if (!fs.existsSync(p)) { return failures.push(pin.file + ': missing'); }
  var buf = fs.readFileSync(p);
  var ok = true;
  if (!pin.banner.test(buf.toString('utf8'))) { failures.push(pin.file + ': version banner ' + pin.banner + ' not found'); ok = false; }
  if (sha(buf) !== pin.sha256) { failures.push(pin.file + ': sha256 ' + sha(buf) + ' != pinned ' + pin.sha256); ok = false; }
  console.log((ok ? 'ok   ' : 'FAIL ') + pin.file);
});

(function() {
  var dir = path.join(ROOT, BOOTSTRAP_LESS.dir);
  var files = fs.readdirSync(dir).filter(function(f) { return (/\.less$/).test(f); }).sort();
  var all = Buffer.concat(files.map(function(f) { return fs.readFileSync(path.join(dir, f)); }));
  var ok = files.length === BOOTSTRAP_LESS.count && BOOTSTRAP_LESS.banner.test(all.toString('utf8')) && sha(all) === BOOTSTRAP_LESS.sha256;
  if (!ok) { failures.push(BOOTSTRAP_LESS.dir + '/*.less: ' + files.length + ' files, sha256 ' + sha(all) + ' (pinned ' + BOOTSTRAP_LESS.count + ' files, ' + BOOTSTRAP_LESS.sha256 + ')'); }
  console.log((ok ? 'ok   ' : 'FAIL ') + BOOTSTRAP_LESS.dir + '/*.less (Bootstrap 2.1.1, ' + files.length + ' files)');
}());

(function() {
  var vendorFiles = [];
  (function walk(d) {
    fs.readdirSync(path.join(ROOT, d)).forEach(function(f) {
      var rel = d + '/' + f;
      if (fs.statSync(path.join(ROOT, rel)).isDirectory()) { walk(rel); } else { vendorFiles.push(rel); }
    });
  }('vendor'));
  var known = PINS.map(function(p) { return p.file; });
  vendorFiles.forEach(function(f) {
    if (known.indexOf(f) < 0 && f.indexOf(BOOTSTRAP_LESS.dir + '/') !== 0) { failures.push(f + ': not in the MIGRATION.md vendor inventory'); }
  });
}());

if (failures.length) {
  console.log('\nVendor baseline drift:\n  ' + failures.join('\n  '));
  process.exit(1);
}
console.log('\nclient/vendor matches the MIGRATION.md inventory (AngularJS 1.2.0-rc.3, jQuery 1.8.2, ui-bootstrap 0.1.0-SNAPSHOT, angular-mocks 1.1.4 skew).');
