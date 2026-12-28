// A command line for running remote access without a window: on a computer that has no
// screen, as a service. The app supplies its name, its permission set and a function
// that builds its adapter; everything else (password, settings, serving, shutdown) is here.

const os = require('os');
const path = require('path');
const { RemoteAccessService } = require('./service');

function defaultDataDir(folderName) {
  const home = os.homedir();
  if (process.platform === 'win32') return path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), folderName);
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', folderName);
  return path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), folderName);
}

function usage({ commandName, appName, permissions, defaultPort, extraHelp }) {
  return `${appName} headless server

Usage: ${commandName} [command] [options]

Commands:
  run            Start the server (default)
  set-password   Set the password browsers sign in with
  config         Show the saved settings, or change them with the options below

Options:
  --port <n>             Port to listen on (default ${defaultPort})
  --bind <address>       Listen on one address only (default: every interface)
  --allow <list>         What browsers may control, besides viewing:
                         all, none, or a comma-separated list of
                         ${permissions.keys.join(', ')}
  --allowed-host <name>  Extra host name browsers may use to reach this computer
                         (repeatable; IP addresses and .local names always work)
  --allow-public         Accept connections from public internet addresses
  --tls-cert <file>      Encrypt with this certificate ...
  --tls-key <file>       ... and this private key, instead of the one this
                         computer makes for itself
  --no-encrypt           Serve plain http (anyone on the network can read it)
  --encrypt              Turn encryption back on (config)
  --data-dir <dir>       Where settings are kept
${extraHelp ? `${extraHelp}\n` : ''}  --password-stdin       set-password: read the password from standard input
  -h, --help             Show this help

With "run", options apply to this run only. With "config", they are saved.
`;
}

function parseArgs(argv, extraValueFlags = []) {
  const out = { command: 'run', options: {}, errors: [] };
  const valueFlags = new Set(['--port', '--bind', '--allow', '--allowed-host', '--tls-cert', '--tls-key', '--data-dir', ...extraValueFlags]);
  const boolFlags = new Set(['--allow-public', '--password-stdin', '--no-encrypt', '--encrypt', '--help', '-h']);
  let commandSeen = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('-')) {
      if (commandSeen || !['run', 'set-password', 'config'].includes(arg)) out.errors.push(`Unknown command: ${arg}`);
      else { out.command = arg; commandSeen = true; }
      continue;
    }
    const eq = arg.indexOf('=');
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    if (boolFlags.has(flag)) {
      out.options[flag === '-h' ? '--help' : flag] = true;
      continue;
    }
    if (!valueFlags.has(flag)) {
      out.errors.push(`Unknown option: ${flag}`);
      continue;
    }
    const value = eq === -1 ? argv[++i] : arg.slice(eq + 1);
    if (value === undefined || value === '') {
      out.errors.push(`${flag} needs a value`);
      continue;
    }
    if (flag === '--allowed-host') (out.options[flag] = out.options[flag] || []).push(value);
    else out.options[flag] = value;
  }
  return out;
}

// "all" | "none" | "a,b" -> permissions object, or an error string.
function parseAllow(value, permissions) {
  const text = String(value || '').trim();
  if (text === 'all') return permissions.normalize({ allowAll: true });
  if (text === 'none') return permissions.normalize({});
  const names = text.split(',').map((s) => s.trim()).filter(Boolean);
  const unknown = names.filter((name) => !permissions.keys.includes(name));
  if (!names.length || unknown.length) {
    return `--allow takes all, none, or a list of: ${permissions.keys.join(', ')}`;
  }
  const perms = {};
  for (const name of names) perms[name] = true;
  return permissions.normalize(perms);
}

// Options -> a settings patch, or an error string.
function patchFromOptions(options, permissions) {
  const patch = {};
  if (options['--port'] !== undefined) {
    const port = Number.parseInt(options['--port'], 10);
    if (!Number.isInteger(port) || port < 1024 || port > 65535 || String(port) !== String(options['--port']).trim()) {
      return '--port takes a number from 1024 to 65535';
    }
    patch.port = port;
  }
  if (options['--bind'] !== undefined) patch.bindAddress = options['--bind'];
  if (options['--allow'] !== undefined) {
    const perms = parseAllow(options['--allow'], permissions);
    if (typeof perms === 'string') return perms;
    patch.permissions = perms;
  }
  if (options['--allowed-host']) patch.allowedHosts = options['--allowed-host'];
  if (options['--allow-public']) patch.allowPublicAddresses = true;
  if (options['--no-encrypt'] && options['--encrypt']) return '--encrypt and --no-encrypt cannot be used together';
  if (options['--no-encrypt']) patch.encrypt = false;
  if (options['--encrypt']) patch.encrypt = true;
  if ((options['--tls-cert'] === undefined) !== (options['--tls-key'] === undefined)) {
    return '--tls-cert and --tls-key have to be given together';
  }
  if (options['--tls-cert'] !== undefined) {
    patch.tlsCertPath = path.resolve(options['--tls-cert']);
    patch.tlsKeyPath = path.resolve(options['--tls-key']);
  }
  return patch;
}

function readHidden(prompt) {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    process.stdout.write(prompt);
    let value = '';
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    const done = (error) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener('data', onData);
      process.stdout.write('\n');
      if (error) reject(error); else resolve(value);
    };
    const onData = (chunk) => {
      for (const ch of String(chunk)) {
        if (ch === '\r' || ch === '\n' || ch === '\u0004') return done();
        if (ch === '\u0003') return done(new Error('Cancelled'));
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else if (ch >= ' ') value += ch;
      }
      return undefined;
    };
    stdin.on('data', onData);
  });
}

function readAllStdin() {
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { data += chunk; });
    process.stdin.on('end', () => resolve(data.replace(/\r?\n$/, '')));
    process.stdin.on('error', reject);
  });
}

// A QR code for a terminal: two characters per module, with the quiet zone it needs.
// It reads as dark-on-light or light-on-dark depending on the terminal; phones read both.
function qrText(rows) {
  const blank = '  '.repeat(rows.length + 4);
  const lines = rows.map((row) => `    ${[...row].map((bit) => (bit === '1' ? '\u2588\u2588' : '  ')).join('')}    `);
  return [blank, blank, ...lines, blank, blank].join('\n');
}

function describeConfig(state, dataDir, permissions) {
  const c = state.config;
  const perms = c.permissions.allowAll
    ? 'everything'
    : (permissions.keys.filter((key) => c.permissions[key]).join(', ') || 'viewing only');
  const encrypted = c.encrypt
    ? (c.ownCertificate ? 'yes, with the supplied certificate' : 'yes, with this computer\'s own certificate')
    : 'no';
  return [
    `Settings folder:     ${dataDir}`,
    `Password:            ${c.hasPassword ? 'set' : 'not set'}`,
    `Port:                ${c.port}`,
    `Listens on:          ${c.bindAddress || 'every interface'}`,
    `Browsers may:        ${perms}`,
    `Encrypted (HTTPS):   ${encrypted}`,
    `Public addresses:    ${c.allowPublicAddresses ? 'accepted' : 'refused'}`,
    `Extra host names:    ${c.allowedHosts.length ? c.allowedHosts.join(', ') : 'none'}`,
  ].join('\n');
}

// definition: {
//   commandName, appName, permissions, defaultPort, dataFolder,
//   extraValueFlags, extraHelp,
//   createApp({ options, dataDir, log }) -> { app, dispose() }   // app: the adapter
// }
async function runCli(definition, argv = process.argv.slice(2), io = {}) {
  const out = io.out || ((text) => process.stdout.write(`${text}\n`));
  const err = io.err || ((text) => process.stderr.write(`${text}\n`));
  const { commandName, permissions } = definition;
  const help = usage({ defaultPort: 8380, ...definition });
  const parsed = parseArgs(argv, definition.extraValueFlags);

  if (parsed.options['--help']) { out(help); return 0; }
  if (parsed.errors.length) { err(`${parsed.errors.join('\n')}\n\n${help}`); return 2; }

  const patch = patchFromOptions(parsed.options, permissions);
  if (typeof patch === 'string') { err(patch); return 2; }

  const log = (message) => out(`[${new Date().toISOString()}] ${message}`);
  const quiet = () => {};
  const dataDir = path.resolve(parsed.options['--data-dir'] || defaultDataDir(definition.dataFolder || commandName));
  const built = await definition.createApp({ options: parsed.options, dataDir, log: parsed.command === 'run' ? log : quiet });
  const service = new RemoteAccessService({
    app: built.app, dataDir, defaultPort: definition.defaultPort, log: parsed.command === 'run' ? log : quiet,
  });
  const finish = async (code) => {
    await service.dispose();
    if (typeof built.dispose === 'function') await built.dispose();
    return code;
  };

  if (parsed.command === 'set-password') {
    let password;
    if (parsed.options['--password-stdin'] || !process.stdin.isTTY) {
      password = await readAllStdin();
    } else {
      password = await readHidden('New password: ');
      const again = await readHidden('Type it again: ');
      if (password !== again) { err('The two entries do not match. Nothing was changed.'); return finish(1); }
    }
    const state = await service.setPassword(password);
    if (state.error) { err(state.error); return finish(1); }
    out('Password saved.');
    return finish(0);
  }

  if (parsed.command === 'config') {
    let state = service.getState();
    if (Object.keys(patch).length) {
      state = await service.update(patch);
      if (state.error) { err(state.error); return finish(1); }
      out('Settings saved.');
    }
    out(describeConfig(state, dataDir, permissions));
    return finish(0);
  }

  // run
  if (!service.getState().config.hasPassword) {
    err(`No password is set yet. Set one first:\n\n  ${commandName} set-password\n`);
    return finish(2);
  }

  // Options given to "run" apply to this run only: they change the live settings
  // without being written to disk.
  service.config = service.store.normalize({ ...service.config, ...patch, enabled: true });
  await service.init();

  const state = service.getState();
  if (!state.status.running) {
    err(state.status.error || 'The server could not start.');
    return finish(1);
  }

  out(`${definition.appName} ${built.app.version || ''} is serving on port ${state.status.port}${state.status.secure ? ' (HTTPS)' : ''}.`.replace('  ', ' '));
  for (const address of state.status.addresses) out(`  ${address.url}`);
  if (state.status.secure && state.status.certificate) {
    out(`Certificate fingerprint (SHA-256): ${state.status.certificate.fingerprint256}`);
    if (state.status.certificate.generated) {
      out('A browser will ask once whether to trust this certificate. Check that it shows the same fingerprint.');
    }
    if (state.status.pairing) {
      // The drawing only where someone is looking: a service's log gets the one line.
      const drawn = state.status.pairing.qr && (io.isTTY !== undefined ? io.isTTY : process.stdout.isTTY);
      out(drawn ? 'To pair the phone app, scan this code with it:' : 'Pairing code for the phone app:');
      if (drawn) out(qrText(state.status.pairing.qr.rows));
      out(state.status.pairing.code);
    }
  } else {
    out('The connection is NOT encrypted. Anyone on the network can read it, including the password.');
  }

  await new Promise((resolve) => {
    let stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      out('Stopping…');
      resolve();
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    if (io.stopSignal) io.stopSignal.then(stop);
  });

  return finish(0);
}

module.exports = { runCli, parseArgs, parseAllow, patchFromOptions, defaultDataDir, usage };
