// Firmware update service: DFU device listing, upload, the latest-release download
// and firmware files sent from a browser. Pure Node (no Electron, no dialogs).
//
// dwm-core locates and drives dfu-util; this layer decides which files may be
// flashed and what platform-specific guidance to show.

const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const { performance } = require('perf_hooks');

const MAX_UPLOAD_BYTES = 4 * 1024 * 1024; // a 512 KB image is about 1.4 MB as Intel HEX
const MAX_KEPT_UPLOADS = 6;
const MAX_REDIRECTS = 5;
const MAX_DOWNLOAD_BYTES = 8 * 1024 * 1024; // twice the largest image that can be uploaded
const RELEASE_CACHE_MS = 5 * 60 * 1000;
const RELEASE_RETRY_MS = 30 * 1000;

function isInside(root, target) {
  return target === root || target.startsWith(root + path.sep);
}

// Resolve `filePath` and require it to be a .hex file under one of `roots`.
// With `strict`, symlinks are resolved first so a link cannot lead outside the roots.
function resolveFirmwarePath(filePath, roots, { strict = false } = {}) {
  if (typeof filePath !== 'string' || !filePath.trim()) return null;
  let resolved = path.resolve(filePath);
  if (!resolved.toLowerCase().endsWith('.hex')) return null;

  let allowedRoots = roots.filter(Boolean).map((root) => path.resolve(root));
  if (strict) {
    try {
      resolved = fs.realpathSync(resolved);
    } catch (_) {
      return null;
    }
    allowedRoots = allowedRoots.map((root) => {
      try { return fs.realpathSync(root); } catch (_) { return null; }
    }).filter(Boolean);
    if (!resolved.toLowerCase().endsWith('.hex')) return null;
  }

  return allowedRoots.some((root) => resolved !== root && isInside(root, resolved)) ? resolved : null;
}

function sanitizeUploadName(name) {
  const base = String(name || '').replace(/\\/g, '/').split('/').pop() || '';
  const cleaned = base.replace(/[^A-Za-z0-9._() -]/g, '_').replace(/^[. ]+/, '').slice(0, 80);
  const stem = cleaned.replace(/\.hex$/i, '') || 'firmware';
  return `${stem}.hex`;
}

class FirmwareService {
  // options: { dwmCore, getDfuUtilPath, homeDir, appDir, platform, releaseRepo, httpsModule, log }
  constructor(options = {}) {
    const core = options.dwmCore;
    if (!core) throw new Error('FirmwareService needs dwmCore');
    this.core = core;
    this.getDfuUtilPath = options.getDfuUtilPath || (() => undefined);
    this.homeDir = options.homeDir || os.homedir();
    this.appDir = options.appDir || null;
    this.platform = options.platform || process.platform;
    this.releaseRepo = options.releaseRepo || 'SteamingCoax/DWM-V2_Firmware';
    this.https = options.httpsModule || https;
    this.log = options.log || (() => {});
    this.uploadsDir = null;
    this.uploadInProgress = false;
    this._release = null;        // { at, info } or { at, error }: the last answer from GitHub
    this._releasePending = null;
  }

  get downloadsDir() {
    return path.join(this.homeDir, 'Downloads', 'DWM-Control-Firmware');
  }

  // Where a file may come from. The desktop window chooses files with a native
  // dialog anywhere in the home folder; a remote connection may only flash a file
  // it uploaded or one this app downloaded.
  rootsFor({ remote } = {}) {
    return remote ? [this.downloadsDir, this.uploadsDir] : [this.homeDir, this.appDir];
  }

  // ─── DFU devices ───────────────────────────────────────────────────────────

  async getDfuDevices() {
    const result = await this.core.listDfuDevices({ command: this.getDfuUtilPath() });

    if (!result.success) {
      const isWindows = this.platform === 'win32';
      return {
        success: false,
        error: isWindows
          ? `Failed to run dfu-util: ${result.error}. Try running as Administrator.`
          : `Failed to run dfu-util: ${result.error}`,
        output: '',
        needsSetup: true,
        windowsHelp: isWindows,
      };
    }

    if (result.devices.length === 0) {
      if (this.platform === 'win32') {
        return {
          success: false,
          error: 'No DFU devices found',
          output: result.output,
          windowsHelp: true,
        };
      }

      if (
        this.platform === 'linux' &&
        /LIBUSB_ERROR_ACCESS|permission denied|cannot open/i.test(result.output)
      ) {
        return {
          success: false,
          error:
            'USB permission denied. Run: sudo usermod -aG plugdev $USER then log out and back in, or run the app with sudo.',
          output: result.output,
        };
      }
    }

    return { success: true, devices: result.devices, output: result.output };
  }

  // ─── Upload to the meter ───────────────────────────────────────────────────

  async uploadFirmware({ hexFilePath, deviceInfo } = {}, { remote = false, onLine } = {}) {
    const resolvedHex = resolveFirmwarePath(hexFilePath, this.rootsFor({ remote }), { strict: remote });
    if (!resolvedHex) {
      return { success: false, error: 'Invalid firmware file path.', output: '' };
    }

    // dfu-util talks to one device at a time; two uploads at once would corrupt both.
    if (this.uploadInProgress) {
      return { success: false, error: 'Another firmware upload is already in progress.', output: '' };
    }
    this.uploadInProgress = true;

    const updater = new this.core.FirmwareUpdater({ command: this.getDfuUtilPath() });
    try {
      const result = await updater.upload(resolvedHex, {
        // Target the chosen DFU device (dfu-util -S); dwm-core ignores empty/unknown serials.
        serial: deviceInfo && typeof deviceInfo.serial === 'string' ? deviceInfo.serial : undefined,
        log: (line) => {
          if (typeof onLine === 'function') onLine(line);
        },
      });
      return { success: result.success, error: result.error, output: result.output };
    } catch (error) {
      return { success: false, error: error.message, output: '' };
    } finally {
      this.uploadInProgress = false;
    }
  }

  // ─── File information ──────────────────────────────────────────────────────

  getFileStats(filePath, { remote = false } = {}) {
    try {
      const normalizedPath = (typeof filePath === 'string') ? filePath : filePath?.filePath;
      if (typeof normalizedPath !== 'string' || !normalizedPath.trim()) {
        throw new Error('Invalid file path argument');
      }

      let resolvedPath;
      if (remote) {
        resolvedPath = resolveFirmwarePath(normalizedPath, this.rootsFor({ remote: true }), { strict: true });
        if (!resolvedPath) throw new Error('Access denied: path is outside the allowed directory');
      } else {
        resolvedPath = path.resolve(normalizedPath);
        if (!resolvedPath.startsWith(this.homeDir + path.sep) && resolvedPath !== this.homeDir) {
          throw new Error('Access denied: path is outside the allowed directory');
        }
      }
      const stats = fs.statSync(resolvedPath);
      return { size: stats.size, mtime: stats.mtime, ctime: stats.ctime };
    } catch (error) {
      throw new Error(`Failed to get file stats: ${error.message}`);
    }
  }

  // ─── Firmware sent from a browser ──────────────────────────────────────────

  // Stores an uploaded Intel HEX image in a private folder and returns its path.
  saveUploadedHex(name, buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new Error('The firmware file is empty.');
    if (buffer.length > MAX_UPLOAD_BYTES) throw new Error('The firmware file is too large.');
    // Refuse anything that is not a firmware image before it touches the disk.
    this.core.parseHex(buffer);

    if (!this.uploadsDir || !fs.existsSync(this.uploadsDir)) {
      // Kept as its real path (on macOS the temp folder is reached through a link), so the
      // path handed back to the browser is the same one the upload is later checked against.
      this.uploadsDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dwm-control-fw-')));
      try { fs.chmodSync(this.uploadsDir, 0o700); } catch (_) { /* not supported on this platform */ }
    }

    const fileName = `${crypto.randomBytes(6).toString('hex')}-${sanitizeUploadName(name)}`;
    const filePath = path.join(this.uploadsDir, fileName);
    fs.writeFileSync(filePath, buffer, { mode: 0o600 });
    this._pruneUploads();
    return { success: true, filePath, size: buffer.length };
  }

  _pruneUploads() {
    try {
      const entries = fs.readdirSync(this.uploadsDir)
        .map((f) => ({ f, t: fs.statSync(path.join(this.uploadsDir, f)).mtimeMs }))
        .sort((a, b) => b.t - a.t);
      for (const { f } of entries.slice(MAX_KEPT_UPLOADS)) {
        try { fs.unlinkSync(path.join(this.uploadsDir, f)); } catch (_) { /* in use */ }
      }
    } catch (_) { /* nothing to prune */ }
  }

  cleanup() {
    if (!this.uploadsDir) return;
    try { fs.rmSync(this.uploadsDir, { recursive: true, force: true }); } catch (_) { /* best effort */ }
    this.uploadsDir = null;
  }

  // ─── Latest release from GitHub ────────────────────────────────────────────

  // The latest release, asked of GitHub at most once every few minutes. GitHub allows 60
  // anonymous requests an hour from one address; without this, several browsers checking
  // (or one that keeps asking) could use that up and leave the owner unable to check.
  latestRelease() {
    const last = this._release;
    if (last && performance.now() - last.at < (last.error ? RELEASE_RETRY_MS : RELEASE_CACHE_MS)) {
      return last.error ? Promise.reject(last.error) : Promise.resolve(last.info);
    }
    if (!this._releasePending) {
      this._releasePending = this.fetchLatestRelease().then(
        (info) => { this._release = { at: performance.now(), info }; return info; },
        (error) => { this._release = { at: performance.now(), error }; throw error; },
      ).finally(() => { this._releasePending = null; });
    }
    return this._releasePending;
  }

  fetchLatestRelease() {
    return new Promise((resolve, reject) => {
      const options = {
        hostname: 'api.github.com',
        path: `/repos/${this.releaseRepo}/releases/latest`,
        method: 'GET',
        headers: {
          'User-Agent': 'DWM-Control-App',
          Accept: 'application/vnd.github.v3+json',
        },
      };

      const req = this.https.request(options, (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          try {
            if (res.statusCode === 200) {
              resolve(JSON.parse(data));
            } else {
              reject(new Error(`GitHub API returned status ${res.statusCode}`));
            }
          } catch (error) {
            reject(new Error(`Failed to parse GitHub API response: ${error.message}`));
          }
        });
      });

      req.on('error', (error) => {
        reject(new Error(`GitHub API request failed: ${error.message}`));
      });

      req.setTimeout(30000, () => {
        req.destroy();
        reject(new Error('GitHub API request timed out'));
      });

      req.end();
    });
  }

  downloadFile(url, filePath, redirectsLeft = MAX_REDIRECTS) {
    return new Promise((resolve, reject) => {
      if (!/^https:\/\//i.test(String(url))) {
        reject(new Error('Download refused: not an https address'));
        return;
      }

      // Settles once, and only after the file is closed, so nothing is still happening
      // to the file when the caller moves on. A stream error (the folder is not
      // writable, the disk is full) is always listened for: an unheard one would take
      // the whole app down.
      const file = fs.createWriteStream(filePath);
      let settled = false;
      const finish = (error, next) => {
        if (settled) return;
        settled = true;
        const done = () => {
          if (next) return next();
          if (!error) return resolve();
          return fs.unlink(filePath, () => reject(error));
        };
        if (file.closed) done();
        else { file.once('close', done); file.destroy(); }
      };
      file.on('error', (error) => finish(error));

      const request = this.https.get(url, (response) => {
        if (response.statusCode === 200) {
          response.on('error', (error) => finish(error));
          let received = 0;
          response.on('data', (chunk) => {
            received += chunk.length;
            if (received > MAX_DOWNLOAD_BYTES) {
              request.destroy();
              finish(new Error('Download refused: the file is too large to be firmware'));
            }
          });
          file.on('finish', () => {
            if (settled) return;
            settled = true;
            file.close(() => resolve());
          });
          response.pipe(file);
        } else if (response.statusCode === 302 || response.statusCode === 301) {
          response.resume();
          if (redirectsLeft <= 0) {
            finish(new Error('Download failed: too many redirects'));
            return;
          }
          // Finish with this (empty) file before the next request reopens the same path.
          finish(null, () => {
            this.downloadFile(response.headers.location, filePath, redirectsLeft - 1).then(resolve, reject);
          });
        } else {
          response.resume();
          finish(new Error(`Download failed with status ${response.statusCode}`));
        }
      });

      request.on('error', (error) => finish(error));
      request.setTimeout(60000, () => {
        request.destroy();
        finish(new Error('Download timed out'));
      });
    });
  }

  async downloadLatestFirmware() {
    try {
      const releaseInfo = await this.latestRelease();
      if (!releaseInfo) throw new Error('No releases found');

      const assets = Array.isArray(releaseInfo.assets) ? releaseInfo.assets : [];
      const hexAsset = assets.find((asset) => String(asset.name || '').toLowerCase().endsWith('.hex'));
      if (!hexAsset) throw new Error('No .hex file found in latest release');

      const downloadsDir = this.downloadsDir;
      if (!fs.existsSync(downloadsDir)) fs.mkdirSync(downloadsDir, { recursive: true });

      // The asset name comes from the network: keep only its base name.
      const fileName = sanitizeUploadName(hexAsset.name);
      const filePath = path.join(downloadsDir, fileName);
      try {
        await this.downloadFile(hexAsset.browser_download_url, filePath);
      } catch (error) {
        try { fs.rmSync(filePath, { force: true }); } catch (_) { /* nothing to remove */ }
        throw error;
      }

      return {
        success: true,
        filePath,
        fileName,
        version: releaseInfo.tag_name,
        size: hexAsset.size,
        releaseDate: releaseInfo.published_at,
      };
    } catch (error) {
      this.log(`GitHub download error: ${error.message}`);
      throw new Error(`Failed to download firmware: ${error.message}`);
    }
  }

  async getLatestFirmwareVersion() {
    try {
      const releaseInfo = await this.latestRelease();
      if (!releaseInfo) throw new Error('No releases found');
      return {
        success: true,
        tag_name: releaseInfo.tag_name,
        name: releaseInfo.name,
        published_at: releaseInfo.published_at,
      };
    } catch (error) {
      this.log(`Firmware version check error: ${error.message}`);
      throw new Error(`Failed to fetch firmware version: ${error.message}`);
    }
  }
}

module.exports = {
  FirmwareService,
  resolveFirmwarePath,
  sanitizeUploadName,
  MAX_UPLOAD_BYTES,
};
