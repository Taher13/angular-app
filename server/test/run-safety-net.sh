#!/usr/bin/env bash
# WS1 server safety net: auth-gate/XSRF/security-route contracts, fixture replay and the
# spot-check self-test, black-box against the unmodified server.js on the local MongoLab emulator.
#
#   server/test/run-safety-net.sh                          # baseline (Node 0.10 + legacy deps)
#   SAFETY_NET_SERVER_NODE=/path/to/node server/test/run-safety-net.sh   # app on another Node
#   SAFETY_NET_TARGET_URL=http://candidate:3000 server/test/run-safety-net.sh  # external candidate
#
# Re-capture fixtures (writes test/fixtures/recorded/*.json):
#   GATEWAY_URL=https://<gateway>/api/1 GATEWAY_API_KEY=<key> node test/fixtures/capture.js
#   node test/fixtures/capture.js --emulator
set -euo pipefail
cd "$(dirname "$0")/.."
node test/support/run-contract.js test/auth-gate.js test/fixture-replay.js test/spot-check.js
