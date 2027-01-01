'use strict';
// Talking to another computer that runs lib/remote-access, from Node: read its pairing
// code, recognise it by its key, sign in, call its channels and follow its events.
//
// Node built-ins only, nothing app-specific, and no storage: the caller decides where a
// paired computer and its password are kept. test/host-client.spec.js enforces the first.

const { HostClient, HostClientError, signInToHost, connectPinned, lookAt, keyPinOf } = require('./client');
const { parsePairingCode, PairingCodeError } = require('./pairing-code');

module.exports = { HostClient, HostClientError, signInToHost, connectPinned, lookAt, keyPinOf, parsePairingCode, PairingCodeError };
