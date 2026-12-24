// Remote access: let browsers on the local network use a desktop app's own interface,
// signed in, encrypted, and limited to what the owner allows.
//
// Self-contained: Node built-ins only, nothing app-specific. See README.md for how an
// app plugs in (an "adapter" object) and for what the module guarantees.

const { RemoteAccessService } = require('./service');
const { createPermissionSet } = require('./permissions');

module.exports = {
  RemoteAccessService,
  createPermissionSet,
  // The command line is only loaded by a program that runs without a window.
  get runCli() { return require('./cli').runCli; },
};
