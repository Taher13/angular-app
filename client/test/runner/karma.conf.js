'use strict';

const fs = require('fs');
const { execSync } = require('child_process');

function detectChromeBin() {
  if (process.env.CHROME_BIN && fs.existsSync(process.env.CHROME_BIN)) {
    return process.env.CHROME_BIN;
  }
  const candidates = [
    '/home/ubuntu/.local/bin/google-chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser'
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  try {
    return execSync('which google-chrome || which chromium || which chromium-browser', {
      encoding: 'utf8'
    }).trim();
  } catch (_) {
    return undefined;
  }
}

const chromeBin = detectChromeBin();
if (chromeBin && !process.env.CHROME_BIN) {
  process.env.CHROME_BIN = chromeBin;
}

module.exports = function (config) {
  config.set({
    basePath: '../..',
    frameworks: ['jasmine'],
    files: [
      'vendor/jquery/jquery.js',
      'vendor/angular/angular.js',
      'vendor/angular/angular-route.js',
      'vendor/mongolab/mongolab-resource.js',
      'test/vendor/angular/angular-mocks.js',
      'vendor/angular-ui/**/*.js',
      'src/**/*.js',
      'test/unit/**/*.spec.js',
      'dist/templates/**/*.js'
    ],
    reporters: ['dots'],
    port: 9876,
    colors: true,
    logLevel: config.LOG_INFO,
    autoWatch: false,
    browsers: ['ChromeHeadlessNoSandbox'],
    customLaunchers: {
      ChromeHeadlessNoSandbox: {
        base: 'ChromeHeadless',
        flags: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage']
      }
    },
    singleRun: true
  });
};
