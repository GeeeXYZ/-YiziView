const { app, BrowserWindow, shell, ipcMain, dialog, protocol, Menu } = require('electron');
const path = require('path');
const { join } = require('path');
const fs = require('fs/promises');
const chokidar = require('chokidar');
const crypto = require('crypto');
const { pathToFileURL } = require('url');
let sharp;
try {
  sharp = require('sharp');
  // Disable libvips file cache so Windows does not hold open locks (EBUSY) on renamed/deleted images
  sharp.cache(false);
} catch (e) {
  console.error('Failed to load sharp:', e);
}

// --- Shared Main Process Helpers ---
const toMediaUrl = (filePath) => {
  if (!filePath) return '';
  return pathToFileURL(filePath).href.replace(/^file:\/{3}/, 'media://local/');
};

const normalizePathKey = (p) => (p ? path.normalize(p).toLowerCase() : '');

async function mapWithConcurrency(items, concurrency, mapper) {
  if (!items || items.length === 0) return [];
  const results = new Array(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(concurrency, items.length);

  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const current = nextIndex++;
      if (current >= items.length) break;
      results[current] = await mapper(items[current], current);
    }
  });

  await Promise.all(workers);
  return results;
}

const getThumbnailCacheDir = () => path.join(app.getPath('userData'), 'thumbnails');
let thumbnailCacheDirReady = false;
async function ensureThumbnailCacheDir() {
  const dir = getThumbnailCacheDir();
  if (!thumbnailCacheDirReady) {
    await fs.mkdir(dir, { recursive: true });
    thumbnailCacheDirReady = true;
  }
  return dir;
}

async function deleteThumbnailsForPaths(filePaths) {
  if (!filePaths || filePaths.length === 0) return 0;
  const cacheDir = getThumbnailCacheDir();
  let cacheFiles;
  try {
    cacheFiles = await fs.readdir(cacheDir);
  } catch {
    return 0;
  }

  const hashSet = new Set(
    filePaths.filter(Boolean).map((p) => crypto.createHash('md5').update(p).digest('hex'))
  );
  if (hashSet.size === 0) return 0;

  const toDelete = cacheFiles.filter((file) => {
    const sepIdx = file.indexOf('_');
    const dotIdx = file.indexOf('.');
    const prefix = sepIdx !== -1 ? file.slice(0, sepIdx) : (dotIdx !== -1 ? file.slice(0, dotIdx) : file);
    return hashSet.has(prefix);
  });

  let deletedCount = 0;
  await mapWithConcurrency(toDelete, 32, async (cacheFile) => {
    try {
      await fs.unlink(path.join(cacheDir, cacheFile));
      deletedCount++;
    } catch { }
  });
  return deletedCount;
}

// --- Serialized In-Memory File Tags Store (eliminates Read-Modify-Write races) ---
const fileTagsPath = path.join(app.getPath('userData'), 'file_tags.json');
let fileTagsCache = null;
let fileTagsLoadPromise = null;
let fileTagsWriteChain = Promise.resolve();

async function getFileTagsStore() {
  if (fileTagsCache !== null) return fileTagsCache;
  if (!fileTagsLoadPromise) {
    fileTagsLoadPromise = fs.readFile(fileTagsPath, 'utf-8')
      .then((data) => {
        const parsed = JSON.parse(data);
        fileTagsCache = (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : {};
        return fileTagsCache;
      })
      .catch(() => {
        fileTagsCache = {};
        return fileTagsCache;
      })
      .finally(() => {
        fileTagsLoadPromise = null;
      });
  }
  return fileTagsLoadPromise;
}

function mutateFileTagsStore(mutator) {
  const run = fileTagsWriteChain.then(async () => {
    const store = await getFileTagsStore();
    const changed = await mutator(store);
    if (changed) {
      await fs.writeFile(fileTagsPath, JSON.stringify(store, null, 2));
    }
    return changed;
  });
  fileTagsWriteChain = run.catch((err) => {
    console.error('[FileTagsStore] Persist error:', err);
  });
  return run;
}

const { autoUpdater } = require('electron-updater');
const pluginManager = require('./managers/PluginManager.cjs');

// Setup detailed updater logging to stdout
autoUpdater.logger = {
  info(msg) { console.log('[updater]', msg); if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('updater-log', 'INFO: ' + msg); },
  warn(msg) { console.warn('[updater]', msg); if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('updater-log', 'WARN: ' + msg); },
  error(msg) { console.error('[updater]', msg); if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('updater-log', 'ERROR: ' + msg); },
  debug(msg) { console.debug('[updater]', msg); if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('updater-log', 'DEBUG: ' + msg); }
};

// autoUpdater config
let isAutoDownloadEnabled = false;
let windowState = {};
try {
  // Use synchronous fs to load settings before app is fully ready
  const fsSync = require('fs');
  const storePath = path.join(app.getPath('userData'), 'update-settings.json');
  if (fsSync.existsSync(storePath)) {
    const data = fsSync.readFileSync(storePath, 'utf8');
    const settings = JSON.parse(data);
    isAutoDownloadEnabled = settings.autoDownload === true;
  }
  
  const windowStatePath = path.join(app.getPath('userData'), 'window-state.json');
  if (fsSync.existsSync(windowStatePath)) {
    windowState = JSON.parse(fsSync.readFileSync(windowStatePath, 'utf8'));
  }
} catch (e) { }
autoUpdater.autoDownload = isAutoDownloadEnabled;
autoUpdater.autoInstallOnAppQuit = true;
autoUpdater.disableDifferentialDownload = true; // Fix for GitHub Releases Checksum mismatch
autoUpdater.disableWebInstaller = true; // Fix warning
autoUpdater.forceDevUpdateConfig = true; // Allow checking in dev mode

const watchers = new Map(); // panelId -> watcher instance

// Register schemes as privileged
protocol.registerSchemesAsPrivileged([
  { scheme: 'media', privileges: { secure: true, supportFetchAPI: true, standard: true, bypassCSP: true } },
  { scheme: 'yiziview-plugin', privileges: { secure: true, supportFetchAPI: true, standard: true, bypassCSP: true } }
]);

// Prevent garbage collection
let mainWindow;

const WECHAT_APP_ID = "wxfc4cbbde568ce709";
const WECHAT_REDIRECT_URI = "https://wx-cloth-ehtgmbzhgb.cn-shenzhen.fcapp.run/client/wx_login_redirect";

function attachHtmlFriendlyHeaders(session) {
  session.webRequest.onHeadersReceived({ urls: ["*://*/*"] }, (details, callback) => {
    const responseHeaders = {};
    for (const [key, values] of Object.entries(details.responseHeaders || {})) {
      const k = key.toLowerCase();
      responseHeaders[k] = Array.isArray(values) ? [...values] : [String(values)];
    }

    const disposition = responseHeaders["content-disposition"]?.[0] ?? "";
    if (/attachment/i.test(disposition)) {
      delete responseHeaders["content-disposition"];
    }

    const ct0 = responseHeaders["content-type"]?.[0]?.split(";")[0]?.trim().toLowerCase() ?? "";
    if (
      ct0 === "application/octet-stream" ||
      ct0 === "binary/octet-stream" ||
      ct0 === "application/x-download" ||
      ct0 === "application/force-download" ||
      ct0 === "application/x-msdownload"||
      ct0 === "text/plain"
    ) {
      responseHeaders["content-type"] = ["text/html; charset=utf-8"];
    }

    callback({ responseHeaders });
  });
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: windowState.bounds?.width || 1200,
    height: windowState.bounds?.height || 800,
    x: windowState.bounds?.x,
    y: windowState.bounds?.y,
    show: false, // Don't show until ready-to-show
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
      webSecurity: false // Temporarily disable
    },
    titleBarStyle: 'hidden', // Custom title bar for that "premium" feel
    titleBarOverlay: {
      color: '#00000000',
      symbolColor: '#ffffff',
      height: 32
    },
    backgroundColor: '#1a1a1a', // Dark theme base
  });

  const isDev = !app.isPackaged;
  const devUrl = 'http://localhost:15173';
  const prodPath = join(__dirname, '../dist/index.html');

  if (isDev) {
    mainWindow.loadURL(devUrl);
    mainWindow.webContents.openDevTools();
  } else {
    mainWindow.loadFile(prodPath);
  }

  mainWindow.once('ready-to-show', () => {
    if (windowState.isMaximized) {
      mainWindow.maximize();
    }
    mainWindow.show();
    // Reset zoom level to 100% on startup to rescue from previous sessions
    mainWindow.webContents.setZoomLevel(0);
  });

  const saveWindowState = () => {
    try {
      if (!mainWindow.isDestroyed()) {
        const fsSync = require('fs');
        const statePath = path.join(app.getPath('userData'), 'window-state.json');
        const state = {
          bounds: mainWindow.getNormalBounds ? mainWindow.getNormalBounds() : mainWindow.getBounds(),
          isMaximized: mainWindow.isMaximized()
        };
        fsSync.writeFileSync(statePath, JSON.stringify(state));
      }
    } catch(e) {
      console.error('Failed to save window state:', e);
    }
  };

  mainWindow.on('close', saveWindowState);

  // Open external links in default browser
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  // Handle Global Shortcuts and UI Zoom Locking
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown') {
      // Enable F12 to open DevTools
      if (input.key === 'F12') {
        mainWindow.webContents.toggleDevTools();
        event.preventDefault();
        return;
      }

      // Handle UI Zoom
      if (input.control || input.meta) {
        // Ctrl + 0: Reset Zoom (Rescue)
        if (input.key === '0') {
          mainWindow.webContents.setZoomLevel(0);
          event.preventDefault();
        }
        // Lock Zoom: Block Ctrl + Plus/Equal and Ctrl + Minus
        else if (input.key === '=' || input.key === '+' || input.key === '-') {
          // If the user wants to be able to zoom in once to get back, 
          // we could allow it, but since we reset it on startup and with Ctrl+0,
          // and they asked to "lock" it, we block these.
          event.preventDefault();
        }
      }
    }
  });
}

app.whenReady().then(async () => {
  // Initialize plugins FIRST (includes OTA file swap on disk)
  // Must happen BEFORE cache clearing so that stale bytecode for old plugin URLs is purged
  await pluginManager.init();

  // Clear HTTP & V8 code caches ONLY after an OTA plugin swap so normal cold starts remain fast
  try {
    if (pluginManager.otaSwapPerformed) {
      const { session } = require('electron');
      await session.defaultSession.clearCache();
      await session.defaultSession.clearCodeCaches({});
      console.log('[PluginManager] Post-swap cache purge complete (HTTP + CodeCache)');
    }
    const updaterCacheDir = path.join(app.getPath('appData'), '../Local', 'yiziview-updater', 'pending');
    await fs.rm(updaterCacheDir, { recursive: true, force: true });
  } catch (e) {
    console.log('[updater] Clean up non-critical cache skipped:', e.message);
  }

  // Register protocol for serving local files
  protocol.registerFileProtocol('media', (request, callback) => {
    let url = request.url.replace('media://local/', '');
    url = url.replace('media://', ''); // robust fallback

    // Strip query strings or hash used for cache busting BEFORE decoding
    const questionMarkIndex = url.indexOf('?');
    if (questionMarkIndex !== -1) {
      url = url.substring(0, questionMarkIndex);
    }
    const hashIndex = url.indexOf('#');
    if (hashIndex !== -1) {
      url = url.substring(0, hashIndex);
    }

    url = decodeURIComponent(url);

    // Safety check just in case valid paths come through weirdly
    try {
      return callback(url);
    } catch (error) {
      console.error('Protocol error:', error);
      return callback(404);
    }
  });

  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });

  // Check for updates shortly after startup
  if (app.isPackaged) {
    setTimeout(() => {
      autoUpdater.checkForUpdatesAndNotify().catch(console.error);
    }, 3000);
  }

  // --- PLUGIN HOT RELOAD (Development) ---
  if (!app.isPackaged) {
      console.log('[Dev] Starting Plugin Watcher for Hot Reload...');
      const pluginsPath = path.join(__dirname, '../plugins');
      const watcher = chokidar.watch(pluginsPath, {
          ignored: /(^|[\/\\])\../, // ignore dotfiles
          persistent: true,
          ignoreInitial: true,
      });

      let reloadTimeout = null;
      watcher.on('all', (event, filePath) => {
          if (filePath.endsWith('.js') || filePath.endsWith('.json') || filePath.endsWith('.css')) {
              // Debounce reload slightly
              clearTimeout(reloadTimeout);
              reloadTimeout = setTimeout(async () => {
                  console.log(`[Plugin HotReload] Triggered by ${event} in ${filePath}`);
                  await pluginManager.scanPlugins();
                  if (mainWindow && !mainWindow.isDestroyed()) {
                      mainWindow.webContents.send('plugin-changed');
                  }
              }, 200);
          }
      });
  }

});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// IPC Handlers
ipcMain.handle('ping', () => 'pong');

ipcMain.handle('plugin-open-wx-login', async (event, payload) => {
  let state = payload;
  let needsPhone = true; // default to true to be safe
  if (typeof payload === 'object' && payload !== null) {
    state = payload.state;
    needsPhone = payload.needsPhone !== false;
  }

  const wxLoginUrl =
    "https://open.weixin.qq.com/connect/qrconnect?" +
    `appid=${WECHAT_APP_ID}&` +
    `redirect_uri=${encodeURIComponent(WECHAT_REDIRECT_URI)}&` +
    "response_type=code&" +
    "scope=snsapi_login&" +
    `state=${encodeURIComponent(state)}` +
    "#wechat_redirect";

  // Ensure singleton login window without duplicating event listeners on reuse
  let isNewWindow = false;
  if (global.wxLoginWindow && !global.wxLoginWindow.isDestroyed()) {
    global.wxLoginWindow.focus();
  } else {
    isNewWindow = true;
    global.wxLoginWindow = new BrowserWindow({
      parent: mainWindow,
      modal: false,
      width: 400,
      height: 500,
      resizable: false,
      minimizable: false,
      maximizable: false,
      autoHideMenuBar: true,
      alwaysOnTop: true,
      closable: true,
      title: 'WeChat Login — YiziView',
      backgroundColor: '#111111',
      webPreferences: {
        partition: `wxqr-unique`,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    global.wxLoginWindow.on('closed', () => {
      global.wxLoginWindow = null;
      global.wxLoginContext = null;
    });
  }
  const loginWindow = global.wxLoginWindow;

  // Update mutable session context for the active login attempt
  global.wxLoginContext = {
    sender: event.sender,
    needsPhone,
    closedSent: false,
  };

  if (isNewWindow) {
    attachHtmlFriendlyHeaders(loginWindow.webContents.session);

    // Inject dark theme CSS after the WeChat page finishes loading
    loginWindow.webContents.on('did-finish-load', () => {
      const ctx = global.wxLoginContext;
      if (!ctx) return;
      const currentUrl = loginWindow.webContents.getURL();

      // If it's the backend redirect page, replace the entire body with a custom UI
      if (currentUrl.startsWith(WECHAT_REDIRECT_URI)) {
        // 1. Kick off original login flow early
        if (!ctx.closedSent && !ctx.sender.isDestroyed()) {
          ctx.sender.send('wx-login-closed');
          ctx.closedSent = true;
        }

        const phoneHtml = ctx.needsPhone ? `
              <div style="margin-top: 30px; width: 100%; max-width: 260px; text-align: center; display: flex; flex-direction: column; gap: 12px; align-items: center;">
                <p style="color: #888; font-size: 12px; letter-spacing: 1px;">Please enter your mobile number<br>to complete registration</p>
                <input type="text" id="phone_input" placeholder="Phone Number" style="width: 200px; background: #222; border: 1px solid #444; color: white; padding: 10px 14px; border-radius: 6px; outline: none; text-align: center; font-size: 14px; letter-spacing: 1px;" />
                <button onclick="window.location.href='https://phone-submit/?phone=' + document.getElementById('phone_input').value" style="width: 200px; background: #3b82f6; border: none; color: white; padding: 10px 14px; border-radius: 6px; cursor: pointer; font-weight: bold; letter-spacing: 1px; margin-top: 4px;">CONTINUE</button>
              </div>
        ` : `
              <div style="margin-top: 30px; text-align: center;">
                <p style="color: #888; font-size: 13px;">Login Complete. You can now close this window.</p>
              </div>
        `;

        if (!ctx.needsPhone) {
          setTimeout(() => {
            if (loginWindow && !loginWindow.isDestroyed()) {
              loginWindow.close();
            }
          }, 1500);
        }

        loginWindow.webContents.executeJavaScript(`
          document.body.innerHTML = \`
            <div style="display: flex; flex-direction: column; align-items: center; justify-content: center; height: 100vh; background-color: #111; color: #fff; font-family: ui-sans-serif, system-ui, sans-serif;">
              <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="#22c55e" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="margin-bottom: 20px;">
                <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"></path>
                <polyline points="22 4 12 14.01 9 11.01"></polyline>
              </svg>
              <h2 style="font-size: 16px; font-weight: 500; letter-spacing: 2px; color: #eee; margin: 0; text-align: center;">AUTHORIZATION SUCCESS</h2>
              \${ \`${phoneHtml}\` }
            </div>
          \`;
        `).catch(() => {});
      } else {
        // It's the WeChat QR code page
        loginWindow.webContents.insertCSS(`
          body, html {
            background: #111 !important;
            color: #ccc !important;
          }
          .wrp_code {
            background: #1a1a1a !important;
            border-radius: 12px !important;
            border: 1px solid #333 !important;
            padding: 20px !important;
          }
          .title {
            color: #eee !important;
          }
          .info {
            color: #888 !important;
          }
          .qrcode img, .impowerBox .qrcode img {
            border-radius: 8px !important;
          }
          /* Hide unnecessary WeChat branding noise */
          .status_browser, .faq, .os-tips, .norma498l_title_desc {
            display: none !important;
          }
          /* Overall container centering */
          .login_container, .qrcode_container, .wrp_code_login, .impowerBox {
            background: transparent !important;
          }
        `).catch(() => {});
      }
    });

    loginWindow.webContents.on('will-navigate', (e, url) => {
      const ctx = global.wxLoginContext;
      if (url.startsWith('https://phone-submit/?phone=')) {
        e.preventDefault();
        const phone = new URL(url).searchParams.get('phone');
        if (phone && phone.trim() !== '' && ctx && !ctx.sender.isDestroyed()) {
          ctx.sender.send('wx-login-phone', phone.trim());
        }
        setTimeout(() => {
          if (loginWindow && !loginWindow.isDestroyed()) {
            loginWindow.close();
          }
        }, 300);
      }
    });

    loginWindow.on('close', () => {
      const ctx = global.wxLoginContext;
      if (ctx && !ctx.closedSent && !ctx.sender.isDestroyed()) {
        ctx.sender.send('wx-login-closed');
        ctx.closedSent = true;
      }
    });
  }

  loginWindow.loadURL(wxLoginUrl);
  return true;
});

ipcMain.handle('get-plugins', () => {
    return pluginManager.getRendererPluginsConfig();
});

ipcMain.handle('get-ota-status', () => {
    return pluginManager.getOtaStatus();
});

ipcMain.handle('get-all-plugins', () => {
    return pluginManager.getAllPlugins();
});

ipcMain.on('plugin-open-dir', () => {
    pluginManager.openPluginDir();
});

ipcMain.handle('plugin-toggle', (event, { id, enabled }) => {
    pluginManager.togglePlugin(id, enabled);
    return true;
});

ipcMain.handle('plugin-delete', async (event, id) => {
    return await pluginManager.deletePlugin(id);
});

ipcMain.handle('plugin-download-asset', async (event, { url, outputPath }) => {
    const https = require('https');
    const http = require('http');
    const fs = require('fs');
    const path = require('path');
    
    return new Promise((resolve) => {
        try {
            fs.mkdirSync(path.dirname(outputPath), { recursive: true });
            const file = fs.createWriteStream(outputPath);
            
            const client = url.startsWith('https') ? https : http;
            client.get(url, (response) => {
                if (response.statusCode >= 200 && response.statusCode < 300) {
                    response.pipe(file);
                    file.on('finish', () => {
                        file.close(() => resolve({ success: true, path: outputPath }));
                    });
                } else {
                    file.close();
                    fs.unlink(outputPath, () => {});
                    resolve({ success: false, error: `HTTP ${response.statusCode}` });
                }
            }).on('error', (err) => {
                fs.unlink(outputPath, () => {});
                resolve({ success: false, error: err.message });
            });
        } catch (e) {
            resolve({ success: false, error: e.message });
        }
    });
});

ipcMain.handle('check-for-updates', async () => {
  try {
    const checkPromise = autoUpdater.checkForUpdates();
    const result = await Promise.race([
      checkPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('Update check timed out after 20 seconds. Network issue?')), 20000))
    ]);
    return result ? { hasUpdate: true, version: result.updateInfo?.version } : null;
  } catch (error) {
    // Return a safe string error to avoid IPC serialization failures
    throw new Error(error.message || String(error));
  }
});
ipcMain.handle('install-update', () => autoUpdater.quitAndInstall(false, true));

let cancellationToken = null;
ipcMain.handle('download-update', async () => {
  try {
    const CancellationToken = require('builder-util-runtime').CancellationToken;
    cancellationToken = new CancellationToken();
    await autoUpdater.downloadUpdate(cancellationToken);
    return true;
  } catch (e) {
    throw new Error(e.message || String(e));
  }
});

ipcMain.handle('cancel-update', () => {
  if (cancellationToken) {
    cancellationToken.cancel();
    cancellationToken = null;
    // Reset state
    currentUpdateState = { state: 'idle', data: [] };
    if (mainWindow) {
      mainWindow.webContents.send('auto-update-state', currentUpdateState);
    }
    return true;
  }
  return false;
});

ipcMain.handle('get-auto-update-setting', () => isAutoDownloadEnabled);
ipcMain.handle('set-auto-update-setting', async (event, enabled) => {
  isAutoDownloadEnabled = enabled;
  autoUpdater.autoDownload = enabled;
  try {
    const storePath = path.join(app.getPath('userData'), 'update-settings.json');
    await fs.writeFile(storePath, JSON.stringify({ autoDownload: enabled }));
    return true;
  } catch (e) {
    return false;
  }
});

// Track the latest state to provide to frontend when requested
let currentUpdateState = { state: 'idle', data: [] };
ipcMain.handle('get-update-state', () => currentUpdateState);

// Forward auto-updater events to the renderer
const updaterEvents = [
  'checking-for-update',
  'update-available',
  'update-not-available',
  'error',
  'download-progress',
  'update-downloaded'
];

updaterEvents.forEach(eventName => {
  autoUpdater.on(eventName, (...args) => {
    let data = [];
    try {
      if (eventName === 'error' && args[0]) {
        data = [args[0].message || String(args[0])];
      } else if (eventName === 'download-progress' && args[0]) {
        data = [{ percent: args[0].percent || 0 }];
      } else if (eventName === 'update-available' && args[0]) {
        data = [{ version: args[0].version || 'unknown' }];
      } else if (eventName === 'update-downloaded') {
        data = []; // Do not pass Info to prevent IPC serialization fail
      }
    } catch (e) {
      console.error('Error extracting updater event args', e);
    }

    currentUpdateState = { state: eventName, data };

    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('auto-update-state', currentUpdateState);
    }
  });
});

ipcMain.handle('select-folder', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory']
  });
  if (result.canceled) return null;
  return result.filePaths[0];
});

ipcMain.handle('unwatch-folder', async (event, panelId) => {
  const existingEntry = watchers.get(panelId);
  if (existingEntry) {
    const oldW = existingEntry.watcher || existingEntry;
    if (oldW && typeof oldW.close === 'function') {
      await oldW.close().catch(() => {});
    }
    watchers.delete(panelId);
  }
  return true;
});

const SUPPORTED_MEDIA_EXTENSIONS = new Set([
  '.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.tiff',
  '.mp4', '.webm', '.mov', '.mkv',
  '.glb', '.gltf'
]);
const SCAN_IGNORED_DIRS = new Set(['.git', 'node_modules', '.vscode', 'build', 'dist', '.yizi-thumbnails', '.thumbcache']);

ipcMain.handle('scan-folder', async (event, args) => {
  const folderPath = typeof args === 'string' ? args : args?.path;
  const panelId = typeof args === 'object' ? (args?.panelId || 'default') : 'default';
  const isRecursive = typeof args === 'object' ? Boolean(args?.isRecursive) : false;

  if (!folderPath) return [];

  try {
    // 1. Manage Watcher for this panel (must match both path AND isRecursive depth!)
    let w;
    const existingEntry = watchers.get(panelId);

    if (
      existingEntry &&
      existingEntry.path === folderPath &&
      existingEntry.isRecursive === isRecursive &&
      existingEntry.watcher
    ) {
      w = existingEntry.watcher;
      w.removeAllListeners('add');
      w.removeAllListeners('unlink');
    } else {
      if (existingEntry) {
        const oldW = existingEntry.watcher || existingEntry;
        if (oldW && typeof oldW.close === 'function') {
          await oldW.close().catch(() => {});
        }
      }

      w = chokidar.watch(folderPath, {
        ignored: /(^|[\/\\])\../,
        persistent: true,
        ignoreInitial: true,
        awaitWriteFinish: {
          stabilityThreshold: 100,
          pollInterval: 100
        },
        depth: isRecursive ? undefined : 0
      });

      watchers.set(panelId, { path: folderPath, isRecursive, watcher: w });
    }

    w.on('add', (changedPath) => {
      if (!event.sender.isDestroyed()) {
        event.sender.send('folder-change', { type: 'add', path: changedPath, panelId });
      }
    });

    w.on('unlink', (changedPath) => {
      if (!event.sender.isDestroyed()) {
        event.sender.send('folder-change', { type: 'unlink', path: changedPath, panelId });
      }
    });

    // 2. Collect supported media file paths
    const mediaPaths = [];
    if (isRecursive) {
      const queue = [{ dir: folderPath, depth: 0 }];
      let head = 0;
      const maxDepth = 20;
      const visitedDirs = new Set([normalizePathKey(folderPath)]);

      while (head < queue.length) {
        const { dir: currentDir, depth } = queue[head++];
        if (depth > maxDepth) continue;

        let entries;
        try {
          entries = await fs.readdir(currentDir, { withFileTypes: true });
        } catch {
          continue;
        }

        for (const entry of entries) {
          if (entry.isDirectory()) {
            if (!entry.name.startsWith('.') && !SCAN_IGNORED_DIRS.has(entry.name)) {
              const nextDir = path.join(currentDir, entry.name);
              const key = normalizePathKey(nextDir);
              if (!visitedDirs.has(key)) {
                visitedDirs.add(key);
                queue.push({ dir: nextDir, depth: depth + 1 });
              }
            }
          } else if (entry.isFile()) {
            const ext = path.extname(entry.name).toLowerCase();
            if (SUPPORTED_MEDIA_EXTENSIONS.has(ext)) {
              mediaPaths.push(path.join(currentDir, entry.name));
            }
          }
        }
      }
    } else {
      const entries = await fs.readdir(folderPath, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const ext = path.extname(entry.name).toLowerCase();
        if (SUPPORTED_MEDIA_EXTENSIONS.has(ext)) {
          mediaPaths.push(path.join(folderPath, entry.name));
        }
      }
    }

    // 3. Stat media files with bounded concurrency to handle 10,000+ files cleanly
    const images = await mapWithConcurrency(mediaPaths, 48, async (fullPath) => {
      const file = path.basename(fullPath);
      const mediaUrl = toMediaUrl(fullPath);

      let subDir = '';
      if (isRecursive) {
        const relPath = path.relative(folderPath, fullPath);
        const parentDir = path.dirname(relPath);
        if (parentDir !== '.' && parentDir !== '') {
          subDir = parentDir.split(path.sep).join('/');
        }
      }

      let size = 0;
      let mtimeMs = 0;
      try {
        const stats = await fs.stat(fullPath);
        size = stats.size;
        mtimeMs = stats.mtimeMs;
      } catch { }

      return {
        name: file,
        path: fullPath,
        url: mediaUrl,
        size,
        mtimeMs,
        subDir
      };
    });

    return images;
  } catch (error) {
    console.error('Error scanning folder:', error);
    return [];
  }
});

async function trashPathsBatch(filePaths) {
  const deletedPaths = [];
  for (const rawPath of filePaths) {
    if (!rawPath) continue;
    try {
      await shell.trashItem(path.normalize(rawPath));
      deletedPaths.push(rawPath);
    } catch (error) {
      console.error(`Error trashing file (${rawPath}):`, error);
    }
  }

  if (deletedPaths.length === 0) return deletedPaths;

  // Cleanup Metadata (Tags) in a single serialized write
  const normalizedDeletedSet = new Set(deletedPaths.map(normalizePathKey));
  const normalizedDeletedPrefixes = deletedPaths.map((p) => normalizePathKey(p) + path.sep);

  await mutateFileTagsStore((fileTags) => {
    let changed = false;
    for (const key of Object.keys(fileTags)) {
      const normKey = normalizePathKey(key);
      if (
        normalizedDeletedSet.has(normKey) ||
        normalizedDeletedPrefixes.some((prefix) => normKey.startsWith(prefix))
      ) {
        delete fileTags[key];
        changed = true;
      }
    }
    return changed;
  }).catch((e) => console.error('Error cleaning up tags:', e));

  // Cleanup all cached thumbnail sizes for deleted paths
  await deleteThumbnailsForPaths(deletedPaths).catch(() => {});

  return deletedPaths;
}

ipcMain.handle('trash-file', async (event, filePath) => {
  const deleted = await trashPathsBatch([filePath]);
  return deleted.length > 0;
});

ipcMain.handle('trash-files', async (event, filePaths) => {
  if (!Array.isArray(filePaths) || filePaths.length === 0) return [];
  return await trashPathsBatch(filePaths);
});

ipcMain.handle('show-item-in-folder', async (event, filePath) => {
  shell.showItemInFolder(filePath);
  return true;
});

ipcMain.handle('create-folder', async (event, { parentPath, folderName }) => {
  try {
    const fullPath = path.join(parentPath, folderName);
    await fs.mkdir(fullPath);
    return true;
  } catch (error) {
    console.error('Error creating folder:', error);
    return false;
  }
});

ipcMain.handle('rename-item', async (event, { oldPath, newName }) => {
  try {
    if (!oldPath || !newName || !newName.trim()) return false;
    const dir = path.dirname(oldPath);
    const newPath = path.join(dir, newName);

    // Guard against silently overwriting another existing file (allow case-only rename on Windows)
    if (normalizePathKey(oldPath) !== normalizePathKey(newPath)) {
      try {
        await fs.access(newPath);
        console.warn(`Rename aborted: destination already exists (${newPath})`);
        return false;
      } catch {
        // Destination does not exist — safe to rename
      }
    }

    await fs.rename(oldPath, newPath);

    // Sync tag associations for renamed file or folder subtree
    const oldNorm = normalizePathKey(oldPath);
    const oldPrefix = oldNorm + path.sep;
    await mutateFileTagsStore((fileTags) => {
      let changed = false;
      for (const key of Object.keys(fileTags)) {
        const keyNorm = normalizePathKey(key);
        if (keyNorm === oldNorm) {
          fileTags[newPath] = fileTags[key];
          if (key !== newPath) delete fileTags[key];
          changed = true;
        } else if (keyNorm.startsWith(oldPrefix)) {
          const rel = path.normalize(key).substring(path.normalize(oldPath).length + 1);
          const updatedPath = path.join(newPath, rel);
          fileTags[updatedPath] = fileTags[key];
          delete fileTags[key];
          changed = true;
        }
      }
      return changed;
    }).catch(() => {});

    // Cleanup stale thumbnails for old path
    await deleteThumbnailsForPaths([oldPath]).catch(() => {});

    return true;
  } catch (err) {
    console.error('Rename failed', err);
    return false;
  }
});

// ============================================
// STS PLUGIN OTA UPDATER HANDLER
// ============================================
ipcMain.handle('plugin-sts-update-download', async (event, { url, sha256Checksum }) => {
  const https = require('https');
  const crypto = require('crypto');
  const { execSync } = require('child_process');
  
  return new Promise(async (resolve, reject) => {
    try {
      console.log(`[PluginUpdater] Starting secure download...`);
      const pluginsDir = path.join(app.getPath('userData'), 'plugins');
      const tempUpdatesDir = path.join(pluginsDir, '.temp-updates');
      
      // Ensure temp directory exists
      await fs.mkdir(tempUpdatesDir, { recursive: true });
      
      const zipPath = path.join(tempUpdatesDir, 'aistudio.zip');
      const extractTarget = path.join(tempUpdatesDir, 'Yizi-studio-AIstudio-new');
      
      // Clean up previous artifacts
      try { await fs.rm(zipPath, { force: true }); } catch (e) {}
      try { await fs.rm(extractTarget, { recursive: true, force: true }); } catch (e) {}

      // Download file stream
      const fileStream = require('fs').createWriteStream(zipPath);
      
      const requestLib = url.startsWith('https:') ? require('https') : require('http');
      requestLib.get(url, (response) => {
        if (response.statusCode < 200 || response.statusCode >= 300) {
          return reject(new Error(`[PluginUpdater] HTTP Failed: ${response.statusCode}`));
        }

        const totalBytes = parseInt(response.headers['content-length'], 10);
        let downloadedBytes = 0;

        response.on('data', (chunk) => {
          downloadedBytes += chunk.length;
          // Send progress to renderer
          if (!event.sender.isDestroyed()) {
             event.sender.send('plugin-update-progress', {
                 percent: totalBytes ? Math.round((downloadedBytes / totalBytes) * 100) : 0
             });
          }
        });

        response.pipe(fileStream);

        fileStream.on('finish', () => {
          fileStream.close(async () => {
             console.log(`[PluginUpdater] Download finished. Verifying SHA-256...`);
             try {
                // Verify SHA256 integrity
                const fileBuffer = await fs.readFile(zipPath);
                const hashSum = crypto.createHash('sha256');
                hashSum.update(fileBuffer);
                const localHash = hashSum.digest('hex');

                if (localHash !== sha256Checksum) {
                   await fs.rm(zipPath, { force: true });
                   return reject(new Error(`[PluginUpdater] CRITICAL: SHA-256 checksum mismatch! Expected ${sha256Checksum}, got ${localHash}. File deleted.`));
                }
                
                console.log(`[PluginUpdater] SHA-256 Validated! Extracting...`);
                // Extract using Windows Native PowerShell to avoid dependencies
                await fs.mkdir(extractTarget, { recursive: true });
                const psCommand = `Expand-Archive -Path "${zipPath}" -DestinationPath "${extractTarget}" -Force`;
                execSync(psCommand, { shell: 'powershell.exe', stdio: 'ignore' });
                
                console.log(`[PluginUpdater] Extraction completed!`);
                await fs.rm(zipPath, { force: true });
                resolve({ success: true });

             } catch (validationErr) {
                 reject(validationErr);
             }
          });
        });
      }).on('error', (err) => {
        fs.unlink(zipPath).catch(()=>{});
        reject(new Error(`[PluginUpdater] Network error: ${err.message}`));
      });

    } catch (err) {
      reject(new Error(`[PluginUpdater] Preparation error: ${err.message}`));
    }
  });
});

ipcMain.handle('app-relaunch', () => {
  console.log('[System] Restarting application due to plugin update...');
  app.relaunch();
  app.exit(0);
});



ipcMain.handle('move-items', async (event, { sourcePaths, targetPath }) => {
  // Move files/folders to targetPath
  let successCount = 0;
  const pathUpdates = []; // Track {oldPath, newPath} for tag updates

  for (const src of sourcePaths) {
    try {
      const fileName = path.basename(src);
      const dest = path.join(targetPath, fileName);
      try {
        await fs.rename(src, dest);
      } catch (err) {
        if (err.code === 'EXDEV') {
          // Cross-device move: copy then delete
          await fs.cp(src, dest, { recursive: true });
          await fs.rm(src, { recursive: true, force: true });
        } else {
          throw err;
        }
      }

      // Track path change for tag updates
      pathUpdates.push({ oldPath: src, newPath: dest });
      successCount++;
    } catch (error) {
      console.error(`Error moving ${src}:`, error);
    }
  }

  // Update tag database with new paths using serialized store
  if (pathUpdates.length > 0) {
    try {
      await mutateFileTagsStore((fileTags) => {
        let changed = false;
        for (const { oldPath, newPath } of pathUpdates) {
          const oldNorm = normalizePathKey(oldPath);
          const oldNormPrefix = oldNorm + path.sep;
          const normOldLen = path.normalize(oldPath).length;

          for (const key of Object.keys(fileTags)) {
            const keyNorm = normalizePathKey(key);
            if (keyNorm === oldNorm) {
              fileTags[newPath] = fileTags[key];
              if (key !== newPath) delete fileTags[key];
              changed = true;
            } else if (keyNorm.startsWith(oldNormPrefix)) {
              const relPath = path.normalize(key).substring(normOldLen + 1);
              const updatedPath = path.join(newPath, relPath);
              fileTags[updatedPath] = fileTags[key];
              delete fileTags[key];
              changed = true;
            }
          }
        }
        return changed;
      });
    } catch (error) {
      console.error('Error updating tag database after move:', error);
    }
    // Invalidate thumbnails only for moved old/new paths (not entire directories)
    const affectedPaths = pathUpdates.flatMap(({ oldPath, newPath }) => [oldPath, newPath]);
    await deleteThumbnailsForPaths(affectedPaths).catch(() => {});
  }

  return successCount;
});

ipcMain.handle('copy-items', async (event, { sourcePaths, targetPath, overwrite = false }) => {
  let successCount = 0;
  for (const src of sourcePaths) {
    try {
      const fileName = path.basename(src);
      let dest = path.join(targetPath, fileName);

      if (!overwrite) {
        // Check collision and auto-rename if not overwriting
        try {
          await fs.access(dest);
          // If exist, generate new name
          const ext = path.extname(fileName);
          const nameBody = path.basename(fileName, ext);
          let counter = 1;
          while (true) {
            const newName = `${nameBody} (Copy${counter > 1 ? ' ' + counter : ''})${ext}`;
            dest = path.join(targetPath, newName);
            try {
              await fs.access(dest);
              counter++;
            } catch {
              break;
            }
          }
        } catch (e) {
          // Dest likely doesn't exist, proceed
        }
      }

      await fs.cp(src, dest, { recursive: true });
      successCount++;
    } catch (error) {
      console.error(`Error copying ${src}:`, error);
    }
  }
  return successCount;
});

ipcMain.handle('check-collisions', async (event, { sourcePaths, targetPath }) => {
  const collisions = [];
  for (const src of sourcePaths) {
    const fileName = path.basename(src);
    const dest = path.join(targetPath, fileName);
    // If we're dropping/pasting in the exact same directory, it's not a standard overwrite collision,
    // it's an auto-copying action. No need to flag it as conflicting in the prompt.
    if (path.normalize(src).toLowerCase() === path.normalize(dest).toLowerCase()) {
      continue;
    }
    try {
      await fs.access(dest);
      collisions.push(fileName);
    } catch (e) {
      // Doesn't exist
    }
  }
  return collisions;
});

const hasSubdirectories = async (dirPath) => {
  try {
    const dir = await fs.opendir(dirPath);
    let hasSub = false;
    for await (const dirent of dir) {
      if (dirent.isDirectory() && !dirent.name.startsWith('.')) {
        hasSub = true;
        break;
      }
    }
    return hasSub;
  } catch (error) {
    return false;
  }
};

const IGNORED_TREE_FOLDERS = new Set([
  'node_modules', '__pycache__', '$RECYCLE.BIN', 'System Volume Information',
  '.git', '.vs', '.idea', '.vscode'
]);

ipcMain.handle('get-subdirectories', async (event, folderPath) => {
  try {
    const dirents = await fs.readdir(folderPath, { withFileTypes: true });
    const folders = dirents.filter(dirent =>
      dirent.isDirectory() &&
      !dirent.name.startsWith('.') &&
      !IGNORED_TREE_FOLDERS.has(dirent.name)
    );

    // Check children with bounded concurrency to prevent EMFILE on huge folder trees
    const result = await mapWithConcurrency(folders, 16, async (dirent) => {
      const fullPath = path.join(folderPath, dirent.name);
      return {
        name: dirent.name,
        path: fullPath,
        hasChildren: await hasSubdirectories(fullPath)
      };
    });

    return result;
  } catch (error) {
    console.error('Error reading subdirectories for:', folderPath, error);
    return [];
  }
});

ipcMain.handle('check-has-subdirectories', async (event, folderPath) => {
  return await hasSubdirectories(folderPath);
});

ipcMain.handle('search-folders', async (event, { roots, query }) => {
  const MAX_RESULTS = 200;
  const MAX_DEPTH = 10;
  const results = [];
  const seenPaths = new Set();
  const visitedDirs = new Set();
  const queryLower = (query || '').toLowerCase();
  if (!queryLower || !Array.isArray(roots) || roots.length === 0) return [];

  const queue = [];
  for (const root of roots) {
    const normRoot = normalizePathKey(root);
    if (visitedDirs.has(normRoot)) continue;
    visitedDirs.add(normRoot);

    const rootName = path.basename(root);
    if (rootName.toLowerCase().includes(queryLower) && !seenPaths.has(normRoot)) {
      seenPaths.add(normRoot);
      results.push({ name: rootName, path: root, hasChildren: null });
    }
    queue.push({ dir: root, depth: 0 });
  }

  let head = 0;
  while (head < queue.length && results.length < MAX_RESULTS) {
    const batch = queue.slice(head, head + 16);
    head += batch.length;

    await Promise.all(batch.map(async ({ dir: dirPath, depth }) => {
      if (depth > MAX_DEPTH || results.length >= MAX_RESULTS) return;
      try {
        const dirents = await fs.readdir(dirPath, { withFileTypes: true });
        for (const dirent of dirents) {
          if (results.length >= MAX_RESULTS) break;
          if (dirent.isDirectory() && !dirent.name.startsWith('.') && !IGNORED_TREE_FOLDERS.has(dirent.name)) {
            const fullPath = path.join(dirPath, dirent.name);
            const normKey = normalizePathKey(fullPath);
            if (visitedDirs.has(normKey)) continue;
            visitedDirs.add(normKey);

            if (dirent.name.toLowerCase().includes(queryLower) && !seenPaths.has(normKey)) {
              seenPaths.add(normKey);
              results.push({ name: dirent.name, path: fullPath, hasChildren: null });
            }
            if (depth + 1 <= MAX_DEPTH) {
              queue.push({ dir: fullPath, depth: depth + 1 });
            }
          }
        }
      } catch {
        // Ignore access errors
      }
    }));
  }

  results.sort((a, b) => a.name.localeCompare(b.name));
  return results;
});

const favoritesPath = path.join(app.getPath('userData'), 'folders.json');

ipcMain.handle('get-favorites', async () => {
  try {
    const data = await fs.readFile(favoritesPath, 'utf-8');
    return JSON.parse(data);
  } catch (error) {
    // If file doesn't exist or error, return empty array
    return [];
  }
});

ipcMain.handle('save-favorites', async (event, favorites) => {
  try {
    await fs.writeFile(favoritesPath, JSON.stringify(favorites, null, 2));
    return true;
  } catch (error) {
    console.error('Error saving favorites:', error);
    return false;
  }
});

// --- Expanded Folders Persistence ---
const expandedFoldersPath = path.join(app.getPath('userData'), 'expanded_folders.json');
let expandedFoldersCache = new Set();
let expandedFoldersLoaded = false;

const loadExpandedFolders = async () => {
  if (expandedFoldersLoaded) return;
  try {
    const data = await fs.readFile(expandedFoldersPath, 'utf-8');
    expandedFoldersCache = new Set(JSON.parse(data));
  } catch (e) {
    expandedFoldersCache = new Set();
  }
  expandedFoldersLoaded = true;
};

// Auto-save debounce
let saveExpandedTimeout = null;
const saveExpandedFolders = () => {
  if (saveExpandedTimeout) clearTimeout(saveExpandedTimeout);
  saveExpandedTimeout = setTimeout(async () => {
    try {
      await fs.writeFile(expandedFoldersPath, JSON.stringify([...expandedFoldersCache], null, 2));
    } catch (e) {
      console.error('Failed to save expanded folders:', e);
    }
  }, 1000); // Save after 1s of inactivity
};

// Crop Image
ipcMain.handle('crop-image', async (event, { imagePath, cropData }) => {
  try {
    const ext = path.extname(imagePath);
    const basename = path.basename(imagePath, ext);
    const dir = path.dirname(imagePath);

    // Always write to a temporary file first to avoid sharp lock errors
    const tempPath = path.join(dir, `${basename}_temp_${Date.now()}${ext}`);
    // Determine the final output path based on overwrite flag inside cropData
    const finalPath = cropData.overwrite ? imagePath : path.join(dir, `${basename}_crop_${Date.now()}${ext}`);

    const fileBuffer = await fs.readFile(imagePath);
    let pipeline = sharp(fileBuffer);

    if (cropData.rotation) {
      // For rotated images, the bounding area changes. Get exact dimensions first.
      const rotated = await pipeline.rotate(cropData.rotation).toBuffer({ resolveWithObject: true });

      let left = Math.round(cropData.x);
      let top = Math.round(cropData.y);
      let width = Math.round(cropData.width);
      let height = Math.round(cropData.height);

      if (left < 0) left = 0;
      if (top < 0) top = 0;
      
      if (left + width > rotated.info.width) {
        left = Math.max(0, rotated.info.width - width);
        if (left + width > rotated.info.width) width = rotated.info.width - left;
      }
      
      if (top + height > rotated.info.height) {
        top = Math.max(0, rotated.info.height - height);
        if (top + height > rotated.info.height) height = rotated.info.height - top;
      }

      // Extract based on the safe parameters, from the rotated buffer.
      pipeline = sharp(rotated.data).extract({ left, top, width, height });
    } else {
      const meta = await pipeline.metadata();
      let left = Math.round(cropData.x);
      let top = Math.round(cropData.y);
      let width = Math.round(cropData.width);
      let height = Math.round(cropData.height);

      // Clamp to image bounds to prevent Sharp extraction errors
      if (left < 0) left = 0;
      if (top < 0) top = 0;
      if (left + width > meta.width) width = meta.width - left;
      if (top + height > meta.height) height = meta.height - top;
      if (width <= 0 || height <= 0) {
        return { success: false, error: 'Crop area is empty after clamping.' };
      }

      pipeline = sharp(fileBuffer).extract({ left, top, width, height });
    }

    if (cropData.targetWidth || cropData.targetHeight) {
      pipeline = pipeline.resize({
        width: cropData.targetWidth || null,
        height: cropData.targetHeight || null,
        fit: 'inside'
      });
    }

    await pipeline.toFile(tempPath);

    // Replace the target file using fs.rename.
    // If overwrite is true, this replaces the original file.
    await fs.rename(tempPath, finalPath);

    if (cropData.overwrite) {
      await deleteThumbnailsForPaths([finalPath]).catch((e) => {
        console.error('Failed to cleanup thumbnail cache for cropped image:', e);
      });
    }

    return { success: true, path: finalPath, timestamp: Date.now() };
  } catch (error) {
    console.error('Failed to crop image:', error);
    return { success: false, error: error.message };
  }
});

// Save Edited Image (from canvas data URL)
ipcMain.handle('save-edited-image', async (event, { imagePath, dataUrl, overwrite }) => {
  try {
    const ext = path.extname(imagePath);
    const basename = path.basename(imagePath, ext);
    const dir = path.dirname(imagePath);

    const tempPath = path.join(dir, `${basename}_temp_${Date.now()}${ext}`);
    const finalPath = overwrite ? imagePath : path.join(dir, `${basename}_edit_${Date.now()}${ext}`);

    // Decode base64 data URL to buffer
    const base64Data = dataUrl.replace(/^data:[^;]+;base64,/, '');
    const buffer = Buffer.from(base64Data, 'base64');

    const lowerExt = ext.toLowerCase();
    if (lowerExt === '.svg') {
      // Direct file write for vector SVGs to bypass Sharp rasterization
      await fs.writeFile(tempPath, buffer);
    } else {
      // Use sharp to convert to the correct format
      let pipeline = sharp(buffer);
      if (lowerExt === '.jpg' || lowerExt === '.jpeg') {
        pipeline = pipeline.jpeg({ quality: 95 });
      } else if (lowerExt === '.png') {
        pipeline = pipeline.png();
      } else if (lowerExt === '.webp') {
        pipeline = pipeline.webp({ quality: 95 });
      }

      await pipeline.toFile(tempPath);
    }
    await fs.rename(tempPath, finalPath);

    if (overwrite) {
      await deleteThumbnailsForPaths([finalPath]).catch((e) => {
        console.error('Failed to cleanup thumbnail cache for edited image:', e);
      });
    }

    return { success: true, path: finalPath, timestamp: Date.now() };
  } catch (error) {
    console.error('Failed to save edited image:', error);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('get-expanded-folders', async () => {
  await loadExpandedFolders();
  return [...expandedFoldersCache];
});

ipcMain.handle('set-folder-expanded', async (event, { path: folderPath, expanded }) => {
  await loadExpandedFolders();
  if (expanded) {
    expandedFoldersCache.add(folderPath);
  } else {
    expandedFoldersCache.delete(folderPath);
  }
  saveExpandedFolders();
  return true;
});

ipcMain.handle('collapse-all-expanded-folders', async () => {
  await loadExpandedFolders();
  expandedFoldersCache.clear();
  saveExpandedFolders();
  return true;
});

ipcMain.handle('read-library-files', async (event, dirPath) => {
  try {
    const fsNode = require('fs');
    if (!fsNode.existsSync(dirPath)) return [];
    
    // Safety check if dir is actually a dir
    const stat = fsNode.statSync(dirPath);
    if (!stat.isDirectory()) return [];

    const files = fsNode.readdirSync(dirPath);
    return files.filter(f => f.endsWith('.txt')).map(f => ({
        name: f,
        path: path.join(dirPath, f)
    }));
  } catch (e) {
    console.error('read-library-files error:', e);
    return [];
  }
});

// Added for AIToolkit to read workflow JSONs
ipcMain.handle('read-workflow-dir', async (event, dirPath) => {
  try {
    const fsNode = require('fs');
    if (!fsNode.existsSync(dirPath)) return [];
    const stat = fsNode.statSync(dirPath);
    if (!stat.isDirectory()) return [];

    const files = fsNode.readdirSync(dirPath);
    return files.filter(f => f.endsWith('.json')).map(f => path.join(dirPath, f));
  } catch (e) {
    console.error('read-workflow-dir error:', e);
    return [];
  }
});

const sessionPath = path.join(app.getPath('userData'), 'session.json');

ipcMain.handle('get-session', async () => {
  try {
    const data = await fs.readFile(sessionPath, 'utf-8');
    return JSON.parse(data);
  } catch (error) {
    return null;
  }
});

ipcMain.handle('save-session', async (event, session) => {
  try {
    await fs.writeFile(sessionPath, JSON.stringify(session, null, 2));
    return true;
  } catch (error) {
    console.error('Error saving session:', error);
    return false;
  }
});

ipcMain.on('start-drag', (event, filePaths) => {
  const iconName = path.join(__dirname, 'assets', 'drag_icon.png');

  if (Array.isArray(filePaths) && filePaths.length > 1) {
    event.sender.startDrag({
      files: filePaths,
      icon: iconName
    });
  } else {
    // Single file fallback (or if array has 1)
    const file = Array.isArray(filePaths) ? filePaths[0] : filePaths;
    event.sender.startDrag({
      file: file,
      icon: iconName
    });
  }
});

const { clipboard } = require('electron');

ipcMain.handle('copy-to-clipboard', async (event, filePaths) => {
  try {
    // Join paths with comma, wrap in single quotes, escape existing single quotes
    // Escape for PowerShell single-quoted strings: only single quotes need doubling
    // Also wrap the entire -Command in a script block to avoid interpretation issues
    const pathsArg = filePaths.map(p => `'${p.replace(/'/g, "''")}'`).join(',');
    const command = `powershell -ExecutionPolicy Bypass -NoProfile -Command "& { Set-Clipboard -Path ${pathsArg} }"`;

    const { exec } = require('child_process');
    return new Promise((resolve) => {
      exec(command, (error) => {
        if (error) {
          console.error('Clipboard Write Error:', error);
          // Fallback to text (better than nothing)
          clipboard.writeText(filePaths.join('\n'));
          resolve(false);
        } else {
          resolve(true);
        }
      });
    });
  } catch (e) {
    console.error('Clipboard copy error:', e);
    return false;
  }
});

const tagsPath = path.join(app.getPath('userData'), 'tags.json');

ipcMain.handle('get-tags', async () => {
  try {
    const data = await fs.readFile(tagsPath, 'utf-8');
    return JSON.parse(data);
  } catch (error) {
    return [];
  }
});

ipcMain.handle('create-tag', async (event, tagName) => {
  try {
    let tags = [];
    try {
      const data = await fs.readFile(tagsPath, 'utf-8');
      tags = JSON.parse(data);
      if (!Array.isArray(tags)) tags = [];
    } catch (e) { tags = []; }

    if (!tags.find(t => t.name === tagName)) {
      tags.push({ name: tagName, id: Date.now().toString() });
      await fs.writeFile(tagsPath, JSON.stringify(tags, null, 2));
    }
    return tags;
  } catch (error) {
    console.error('Error creating tag:', error);
    return [];
  }
});

ipcMain.handle('delete-tag', async (event, tagName) => {
  try {
    // 1. Delete from tags.json
    let tags = [];
    try {
      const data = await fs.readFile(tagsPath, 'utf-8');
      tags = JSON.parse(data);
      if (!Array.isArray(tags)) tags = [];
    } catch (e) { return []; }

    const newTags = tags.filter(t => t.name !== tagName);
    await fs.writeFile(tagsPath, JSON.stringify(newTags, null, 2));

    // 2. Remove tag from all files in file_tags.json via serialized store
    try {
      await mutateFileTagsStore((fileTags) => {
        let changed = false;
        for (const filePath in fileTags) {
          const tagList = fileTags[filePath];
          if (Array.isArray(tagList) && tagList.includes(tagName)) {
            fileTags[filePath] = tagList.filter(t => t !== tagName);
            if (fileTags[filePath].length === 0) {
              delete fileTags[filePath];
            }
            changed = true;
          }
        }
        return changed;
      });
    } catch (error) {
      console.error('Error cleaning up file tags:', error);
    }

    return newTags;
  } catch (error) {
    console.error('Error deleting tag:', error);
    return [];
  }
});

ipcMain.handle('rename-tag', async (event, { oldName, newName }) => {
  try {
    if (!oldName || !newName || oldName === newName) return [];

    // 1. Update tags definitions
    let tags = [];
    try {
      const data = await fs.readFile(tagsPath, 'utf-8');
      tags = JSON.parse(data);
    } catch (e) { tags = []; }

    const tagIndex = tags.findIndex(t => t.name === oldName);
    if (tagIndex === -1) return tags; // Tag not found

    // Check if new name already exists
    if (tags.find(t => t.name === newName)) {
      // Merge? or Error? For now simple error or skip
      console.warn('Tag rename failed: new name already exists');
      return tags;
    }

    tags[tagIndex].name = newName;
    await fs.writeFile(tagsPath, JSON.stringify(tags, null, 2));

    // 2. Update file associations via serialized store
    await mutateFileTagsStore((fileTags) => {
      let changed = false;
      for (const filePath in fileTags) {
        const fileTagList = fileTags[filePath];
        if (Array.isArray(fileTagList) && fileTagList.includes(oldName)) {
          fileTags[filePath] = fileTagList.map(t => t === oldName ? newName : t);
          changed = true;
        }
      }
      return changed;
    });

    return tags;
  } catch (error) {
    console.error('Error renaming tag:', error);
    return [];
  }
});

ipcMain.handle('add-files-to-tag', async (event, { files, tagName }) => {
  try {
    if (!files || !Array.isArray(files)) return false;

    await mutateFileTagsStore((fileTags) => {
      let changed = false;
      for (const filePath of files) {
        if (!filePath) continue;
        if (!fileTags[filePath]) fileTags[filePath] = [];
        if (!fileTags[filePath].includes(tagName)) {
          fileTags[filePath].push(tagName);
          changed = true;
        }
      }
      return changed;
    });
    return true;
  } catch (error) {
    console.error('Error adding files to tag:', error);
    return false;
  }
});

ipcMain.handle('remove-files-from-tag', async (event, { files, tagName }) => {
  try {
    if (!files || !Array.isArray(files)) return true;

    await mutateFileTagsStore((fileTags) => {
      let changed = false;
      for (const filePath of files) {
        if (fileTags[filePath]) {
          fileTags[filePath] = fileTags[filePath].filter(t => t !== tagName);
          if (fileTags[filePath].length === 0) delete fileTags[filePath];
          changed = true;
        }
      }
      return changed;
    });
    return true;
  } catch (error) {
    console.error('Error removing files from tag:', error);
    return false;
  }
});

ipcMain.handle('get-files-by-tag', async (event, { tagNames, mode }) => {
  try {
    const fileTags = await getFileTagsStore();

    const tagsToFind = Array.isArray(tagNames) ? tagNames : [tagNames];
    if (tagsToFind.length === 0) return [];

    const filterMode = mode || 'union';
    const candidatePaths = [];

    for (const [filePath, tags] of Object.entries(fileTags)) {
      if (!filePath || filePath === 'undefined' || filePath === 'null' || !Array.isArray(tags)) continue;

      const match = filterMode === 'intersection'
        ? tagsToFind.every(t => tags.includes(t))
        : tags.some(t => tagsToFind.includes(t));

      if (match) candidatePaths.push(filePath);
    }

    const statResults = await mapWithConcurrency(candidatePaths, 32, async (filePath) => {
      try {
        const stats = await fs.stat(filePath);
        if (!stats.isFile()) return null;
        return {
          name: path.basename(filePath),
          path: filePath,
          url: toMediaUrl(filePath),
          size: stats.size,
          mtimeMs: stats.mtimeMs
        };
      } catch {
        return null;
      }
    });

    return statResults.filter(Boolean);
  } catch (error) {
    console.error('Error getting files by tag:', error);
    return [];
  }
});

ipcMain.handle('get-tags-for-files', async (event, filePaths) => {
  try {
    const fileTags = await getFileTagsStore();
    const result = {};
    for (const filePath of filePaths) {
      result[filePath] = fileTags[filePath] || [];
    }
    return result;
  } catch (error) {
    console.error('Error getting tags for files:', error);
    return {};
  }
});

ipcMain.handle('read-clipboard', async () => {
  const formats = clipboard.availableFormats();

  // 1. Try text/uri-list (Common for linux/browsers/some apps)
  if (formats.includes('text/uri-list')) {
    try {
      const buffer = clipboard.readBuffer('text/uri-list');
      // Usually utf-8 or ascii
      const str = buffer.toString('utf-8');
      // Format: line by line, each is a URI (file://...)
      const paths = str.split(/[\r\n]+/)
        .filter(line => line.trim().startsWith('file://'))
        .map(line => {
          try {
            const urlObj = new URL(line.trim());
            if (urlObj.protocol === 'file:') {
              let p = urlObj.pathname;
              // Windows fix: /D:/foo -> D:/foo
              if (process.platform === 'win32' && /^\/[a-zA-Z]:/.test(p)) {
                p = p.substring(1);
              }
              return decodeURIComponent(p);
            }
          } catch (e) { return null; }
          return null;
        })
        .filter(p => p);

      if (paths.length > 0) {
        return paths.join('\n');
      }
    } catch (e) {
      console.error('URI List parse error:', e);
    }
  }

  // 2. Try Standard Text
  let content = clipboard.readText();
  // Check if content looks like file paths (absolute paths specific to OS)
  if (content && /^[a-zA-Z]:\\/.test(content.trim())) {
    return content;
  }

  // 3. PowerShell for Multi-File (CF_HDROP)
  try {
    const { exec } = require('child_process');
    const psTimeout = new Promise(resolve => setTimeout(() => resolve('timeout'), 2000));

    const psRun = new Promise((resolve) => {
      // Updated command: Use JSON encoding to avoid console encoding issues (GBK/UTF-8)
      const cmd = 'powershell -ExecutionPolicy Bypass -NoProfile -Command "& { @(Get-Clipboard -Format FileDropList).FullName | ConvertTo-Json -Compress }"';
      exec(cmd, (error, stdout) => {
        if (error) {
          console.error('PS Error:', error);
          resolve('');
        } else {
          try {
            const json = JSON.parse(stdout.trim());
            const paths = Array.isArray(json) ? json.join('\n') : json;
            resolve(paths);
          } catch (e) {
            // If not valid JSON, process output empty or fallback
            // console.warn('PS JSON Parse Error (maybe empty):', e); 
            resolve('');
          }
        }
      });
    });

    const psResult = await Promise.race([psRun, psTimeout]);
    if (psResult && psResult !== 'timeout') {
      return psResult;
    }
  } catch (err) {
    console.error('PS Exception:', err);
  }

  // 4. Fallback: FileNameW
  if (formats.includes('FileNameW')) {
    try {
      const buffer = clipboard.readBuffer('FileNameW');
      let filePath = buffer.toString('ucs2');
      filePath = filePath.replace(/\0/g, '');
      if (filePath) return filePath;
    } catch (e) {
      console.error('Buffer read error:', e);
    }
  }

  return content || '';
});

ipcMain.handle('read-image-metadata', async (event, filePath) => {
  try {
    if (!filePath || path.extname(filePath).toLowerCase() !== '.png') return {};
    const buffer = await fs.readFile(filePath);

    // Simple PNG Text Chunk Reader
    // Signature: 89 50 4E 47 0D 0A 1A 0A
    if (buffer[0] !== 0x89 || buffer[1] !== 0x50) return {}; // Not PNG

    let offset = 8;
    const result = { parameters: '', prompt: '', workflow: '' };

    while (offset < buffer.length) {
      if (offset + 8 > buffer.length) break;
      const length = buffer.readUInt32BE(offset);
      const type = buffer.toString('ascii', offset + 4, offset + 8);
      offset += 8;

      if (type === 'tEXt') {
        // Keyword null Text
        let nullByteIndex = -1;
        for (let i = 0; i < length; i++) {
          if (buffer[offset + i] === 0) {
            nullByteIndex = i;
            break;
          }
        }
        if (nullByteIndex !== -1) {
          const keyword = buffer.toString('latin1', offset, offset + nullByteIndex);
          const text = buffer.toString('latin1', offset + nullByteIndex + 1, offset + length);
          if (keyword === 'parameters') result.parameters = text;
          if (keyword === 'prompt') result.prompt = text;
          if (keyword === 'workflow') result.workflow = text;
        }
      }

      offset += length + 4; // +4 for CRC
    }

    // If prompt is missing but workflow exists (common in ComfyUI), try to extract from workflow
    if (!result.prompt && result.workflow) {
      try {
        const workflow = JSON.parse(result.workflow);
        // Look for nodes with class_type 'Text Multiline', 'Primitive', etc.
        // Or finding nodes that are inputs to KSampler/CLIPTextEncode

        let foundText = [];

        // Strategy 1: Iterate all nodes and find specific text widgets
        if (workflow.nodes) {
          workflow.nodes.forEach(node => {
            if (node.widgets_values) {
              // Arrays of strings are potential prompts
              node.widgets_values.forEach(val => {
                if (typeof val === 'string' && val.length > 20) {
                  // Heuristic: Long strings are likely prompts
                  foundText.push(val);
                }
              });
            }
          });
        }

        // Strategy 2: If API format (object with keys as node IDs)
        if (!workflow.nodes && typeof workflow === 'object') {
          Object.values(workflow).forEach(node => {
            if (node.inputs && node.inputs.text && typeof node.inputs.text === 'string') {
              foundText.push(node.inputs.text);
            }
            // Handle 'Text Multiline' specifically as per user request
            if (node.class_type === 'Text Multiline' && node.inputs && node.inputs.text) {
              // Add to start if it's explicitly a text node
              foundText.unshift(node.inputs.text);
            }
            // CLIPTextEncode usually has 'text' input
            if (node.class_type === 'CLIPTextEncode' && node.inputs && node.inputs.text) {
              foundText.push(node.inputs.text);
            }
          });
        }

        if (foundText.length > 0) {
          // Join distinctive prompts
          result.prompt = [...new Set(foundText)].join('\n\n');
        }
      } catch (e) {
        // Ignore parse errors
      }
    }

    // Also check 'prompt' JSON content if it exists but is raw JSON
    if (result.prompt && result.prompt.trim().startsWith('{')) {
      try {
        // If prompt is actually the API JSON (common in some save workflows)
        const promptJson = JSON.parse(result.prompt);
        let foundText = [];
        Object.values(promptJson).forEach(node => {
          if (node.inputs && node.inputs.text && typeof node.inputs.text === 'string') {
            foundText.push(node.inputs.text);
          }
        });
        if (foundText.length > 0) {
          result.prompt_parsed = [...new Set(foundText)].join('\n\n');
        }
      } catch (e) { }
    }

    return result;
  } catch (error) {
    console.error('Error reading metadata:', error);
    return {};
  }
});

ipcMain.handle('get-image-dimensions', async (event, filePath) => {
  if (!filePath || !sharp) return null;
  try {
    const meta = await sharp(filePath, { failOn: 'none' }).metadata();
    if (!meta || !meta.width || !meta.height) return null;
    // Account for EXIF orientation 5-8 which swaps width/height
    const rotated = meta.orientation && meta.orientation >= 5 && meta.orientation <= 8;
    return {
      width: rotated ? meta.height : meta.width,
      height: rotated ? meta.width : meta.height
    };
  } catch {
    return null;
  }
});

// --- Viewport-First (LIFO) Streaming Thumbnail System with Cancellation & Deduping ---
const thumbnailQueue = [];
const activeThumbnailRequests = new Map(); // requestKey -> Promise
const MAX_CONCURRENT_THUMBNAILS = 4;
const MAX_QUEUED_THUMBNAILS = 200;
let servingThumbnails = 0;

async function processThumbnailQueue() {
  if (servingThumbnails >= MAX_CONCURRENT_THUMBNAILS || thumbnailQueue.length === 0) return;

  servingThumbnails++;
  // LIFO: always prioritize the most recently scrolled-in viewport items
  const task = thumbnailQueue.pop();
  if (!task) {
    servingThumbnails--;
    return;
  }

  try {
    const result = await generateThumbnailInternal(task.filePath, task.size);
    task.resolve(result);
  } catch (err) {
    task.reject(err);
  } finally {
    servingThumbnails--;
    processThumbnailQueue();
  }
}

async function generateThumbnailInternal(filePath, size = 600) {
  const cacheDir = await ensureThumbnailCacheDir();
  const hash = crypto.createHash('md5').update(filePath).digest('hex');
  const cachePath = path.join(cacheDir, `${hash}_${size}.jpg`);

  try {
    const [sourceStats, cacheStats] = await Promise.all([fs.stat(filePath), fs.stat(cachePath)]);
    if (sourceStats.mtimeMs <= cacheStats.mtimeMs) {
      return toMediaUrl(cachePath);
    }
  } catch { }

  // Atomic streaming write directly from file path (no full-file Buffer copy in Node heap)
  const tmpPath = `${cachePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    await sharp(filePath, { failOn: 'none', sequentialRead: true })
      .rotate() // Correctly apply EXIF auto-orientation
      .resize(size, size, { fit: 'outside', withoutEnlargement: true })
      .jpeg({ quality: 85 })
      .toFile(tmpPath);
  } catch (error) {
    await fs.unlink(tmpPath).catch(() => {});
    throw error;
  }
  await fs.rename(tmpPath, cachePath);

  return toMediaUrl(cachePath);
}

const MODEL_THUMBNAIL_CACHE_VERSION = 'v2';

ipcMain.handle('get-thumbnail', async (event, filePath, size = 600) => {
  const ext = path.extname(filePath).toLowerCase();
  if (['.mp4', '.webm', '.mov', '.mkv'].includes(ext)) {
    return toMediaUrl(filePath);
  }

  // 3D models are rendered offscreen in the renderer and persisted into the shared thumbnail cache
  if (['.glb', '.gltf'].includes(ext)) {
    const cacheDir = getThumbnailCacheDir();
    const hash = crypto.createHash('md5').update(filePath).digest('hex');
    const cachePath = path.join(cacheDir, `${hash}_${size}_${MODEL_THUMBNAIL_CACHE_VERSION}.jpg`);
    try {
      const [sourceStats, cacheStats] = await Promise.all([fs.stat(filePath), fs.stat(cachePath)]);
      if (sourceStats.mtimeMs <= cacheStats.mtimeMs) {
        return toMediaUrl(cachePath);
      }
    } catch { }
    return null;
  }

  if (!sharp) return toMediaUrl(filePath);

  const requestKey = `${filePath}_${size}`;
  if (activeThumbnailRequests.has(requestKey)) {
    return activeThumbnailRequests.get(requestKey);
  }

  // Bound queue length so extreme scroll bursts never accumulate unbounded stale tasks
  while (thumbnailQueue.length >= MAX_QUEUED_THUMBNAILS) {
    const evicted = thumbnailQueue.shift();
    if (evicted) {
      activeThumbnailRequests.delete(evicted.requestKey);
      evicted.resolve(null);
    }
  }

  const promise = new Promise((resolve, reject) => {
    thumbnailQueue.push({ requestKey, filePath, size, resolve, reject });
    processThumbnailQueue();
  }).finally(() => {
    activeThumbnailRequests.delete(requestKey);
  });

  activeThumbnailRequests.set(requestKey, promise);
  return promise;
});

ipcMain.handle('cancel-thumbnails', (event, filePaths) => {
  if (!Array.isArray(filePaths) || filePaths.length === 0) return 0;
  const cancelSet = new Set(filePaths);
  let cancelled = 0;
  for (let i = thumbnailQueue.length - 1; i >= 0; i--) {
    if (cancelSet.has(thumbnailQueue[i].filePath)) {
      const [task] = thumbnailQueue.splice(i, 1);
      activeThumbnailRequests.delete(task.requestKey);
      task.resolve(null);
      cancelled++;
    }
  }
  return cancelled;
});

ipcMain.handle('save-thumbnail-cache', async (event, { filePath, size = 600, dataUrl }) => {
  if (!filePath || typeof dataUrl !== 'string') return null;
  try {
    const match = dataUrl.match(/^data:image\/(jpeg|jpg|png|webp);base64,(.+)$/i);
    if (!match) return null;

    const cacheDir = await ensureThumbnailCacheDir();
    const hash = crypto.createHash('md5').update(filePath).digest('hex');
    const cachePath = path.join(cacheDir, `${hash}_${size}_${MODEL_THUMBNAIL_CACHE_VERSION}.jpg`);
    const tmpPath = `${cachePath}.${process.pid}.${Date.now()}.tmp`;

    const buffer = Buffer.from(match[2], 'base64');
    await fs.writeFile(tmpPath, buffer);
    await fs.rename(tmpPath, cachePath);

    return toMediaUrl(cachePath);
  } catch (error) {
    console.error('Failed to save thumbnail cache:', error);
    return null;
  }
});

ipcMain.handle('clear-thumbnail-cache', async () => {
  const cacheDir = getThumbnailCacheDir();
  try {
    // Drain any queued thumbnail tasks
    while (thumbnailQueue.length > 0) {
      const task = thumbnailQueue.pop();
      activeThumbnailRequests.delete(task.requestKey);
      task.resolve(null);
    }
    await fs.rm(cacheDir, { recursive: true, force: true });
    thumbnailCacheDirReady = false;
    await ensureThumbnailCacheDir();
    return { success: true };
  } catch (error) {
    console.error('Failed to clear thumbnail cache:', error);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('invalidate-thumbnails', async (event, filePaths) => {
  if (!Array.isArray(filePaths) || filePaths.length === 0) return { success: true, count: 0 };
  try {
    const count = await deleteThumbnailsForPaths(filePaths);
    return { success: true, count };
  } catch (error) {
    console.error('Failed to invalidate thumbnails:', error);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('clear-thumbnails-for-folder', async (event, folderPath) => {
  try {
    const dirents = await fs.readdir(folderPath, { withFileTypes: true });
    const files = dirents.filter(d => d.isFile()).map(d => path.join(folderPath, d.name));
    const deletedCount = await deleteThumbnailsForPaths(files);
    return { success: true, count: deletedCount };
  } catch (error) {
    console.error('Failed to clear thumbnails for folder:', error);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('set-network-mode', async (event, mode) => {
  try {
    const { session } = require('electron');
    if (mode === 'direct') {
      await session.defaultSession.setProxy({ mode: 'direct', proxyRules: 'direct://' });
      console.log('Network Mode: Forced DIRECT (Proxy Bypassed)');
    } else {
      await session.defaultSession.setProxy({ mode: 'system' });
      console.log('Network Mode: SYSTEM (Proxy Enabled)');
    }
    return { success: true };
  } catch (error) {
    console.error('Failed to set network mode:', error);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('export-settings', async (event, frontendSettings) => {
  const { filePath } = await dialog.showSaveDialog(mainWindow, {
    title: 'Export User Settings',
    defaultPath: 'yiziview_settings_backup.json',
    filters: [{ name: 'JSON Files', extensions: ['json'] }]
  });

  if (!filePath) return { success: false };

  try {
    let tags = [];
    try { tags = JSON.parse(await fs.readFile(tagsPath, 'utf8')); } catch (e) { }

    let fileTags = {};
    try { fileTags = JSON.parse(await fs.readFile(fileTagsPath, 'utf8')); } catch (e) { }

    let folders = [];
    try { folders = JSON.parse(await fs.readFile(favoritesPath, 'utf8')); } catch (e) { }

    let expandedFolders = [];
    try { expandedFolders = JSON.parse(await fs.readFile(expandedFoldersPath, 'utf8')); } catch (e) { }

    const exportData = {
      tags,
      fileTags,
      folders,
      expandedFolders,
      frontendSettings: frontendSettings || {}
    };
    await fs.writeFile(filePath, JSON.stringify(exportData, null, 2));

    return { success: true, path: filePath };
  } catch (error) {
    console.error('Failed to export settings:', error);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('import-settings', async () => {
  const { filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: 'Import User Settings',
    filters: [{ name: 'JSON Files', extensions: ['json'] }],
    properties: ['openFile']
  });

  if (!filePaths || filePaths.length === 0) return { success: false };

  try {
    const importData = JSON.parse(await fs.readFile(filePaths[0], 'utf8'));

    // Import Tag List
    if (importData.tags && Array.isArray(importData.tags)) {
      let currentTags = [];
      try { currentTags = JSON.parse(await fs.readFile(tagsPath, 'utf8')); } catch (e) { }

      // Merge tags by name
      const tagMap = new Map();
      currentTags.forEach(t => tagMap.set(t.name, t));
      importData.tags.forEach(t => {
        if (!tagMap.has(t.name)) {
          tagMap.set(t.name, t);
        }
      });
      await fs.writeFile(tagsPath, JSON.stringify(Array.from(tagMap.values()), null, 2));
    }

    // Import File-Tag Associations via serialized store so in-memory cache stays in sync
    if (importData.fileTags && typeof importData.fileTags === 'object') {
      await mutateFileTagsStore((fileTags) => {
        let changed = false;
        for (const [fPath, tags] of Object.entries(importData.fileTags)) {
          if (!Array.isArray(tags)) continue;
          if (fileTags[fPath]) {
            fileTags[fPath] = Array.from(new Set([...fileTags[fPath], ...tags]));
          } else {
            fileTags[fPath] = [...tags];
          }
          changed = true;
        }
        return changed;
      });
    }

    // Import Folders (Favorites)
    if (importData.folders && Array.isArray(importData.folders)) {
      let currentFolders = [];
      try { currentFolders = JSON.parse(await fs.readFile(favoritesPath, 'utf8')); } catch (e) { }
      const folderMap = new Map();
      currentFolders.forEach(f => folderMap.set(f.path, f));
      importData.folders.forEach(f => {
        if (!folderMap.has(f.path)) {
          folderMap.set(f.path, f);
        }
      });
      await fs.writeFile(favoritesPath, JSON.stringify(Array.from(folderMap.values()), null, 2));
    }

    // Import Expanded Folders
    if (importData.expandedFolders && Array.isArray(importData.expandedFolders)) {
      let currentExpanded = new Set();
      try { currentExpanded = new Set(JSON.parse(await fs.readFile(expandedFoldersPath, 'utf8'))); } catch (e) { }
      importData.expandedFolders.forEach(f => currentExpanded.add(f));
      
      if (typeof expandedFoldersCache !== 'undefined') {
        importData.expandedFolders.forEach(f => expandedFoldersCache.add(f));
      }
      await fs.writeFile(expandedFoldersPath, JSON.stringify(Array.from(currentExpanded), null, 2));
    }

    return { 
      success: true, 
      count: (importData.tags?.length || 0),
      frontendSettings: importData.frontendSettings || null
    };
  } catch (error) {
    console.error('Failed to import settings:', error);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('get-dirname', (event, p) => path.dirname(p));
ipcMain.handle('get-basename', (event, p) => path.basename(p));
