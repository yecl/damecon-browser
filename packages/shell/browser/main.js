import path from 'path'
import fsSync, { utimesSync } from 'fs'
import {
  app,
  session,
  BrowserWindow,
  Notification,
  ipcMain,
  MenuItem,
  nativeTheme,
  dialog,
  webFrameMain,
} from 'electron'
import { EventEmitter } from 'events'
import http from 'http'
import net from 'net'
import https from 'https'
import { HttpsProxyAgent } from 'https-proxy-agent'
import { SocksProxyAgent } from 'socks-proxy-agent'
import * as builtinKccp from './kccp'
import { zoomGameTab } from './game-zoom'
import { pinKc3Id } from './kc3-id'
import { createExtensionManager } from './extension-manager'
import { setLanguage, t } from './i18n'

const defaultAgents = { http: http.globalAgent, https: https.globalAgent }

if (require('electron-squirrel-startup')) app.quit()
app.setAppUserModelId('net.tsunkit.damecon')

// damecon config
import ConfigStore from 'configstore'
import { configSchema, updateConfigDefaults, populateConfigDefaults } from './ui/config-utils.js'

// These two break if using import syntax...?
const { ElectronChromeExtensions } = require('electron-chrome-extensions')
const { installChromeWebStore } = require('electron-chrome-web-store')

import { buildChromeContextMenu } from 'electron-chrome-context-menu'
import setupMenu from './menu'
import Tabs from './tabs'

import { setTimeout as delay } from 'timers/promises'
import { debug, error } from 'console'

// for wildcard matching URLs to hide address bar for

// Updaters
import './workers/worker-shim'
import updateWorker from 'worker-loader!./workers/updater-worker.js'

const homePath = app.getPath('home')
const hideHome = function (filePath) {
  return filePath.replace(homePath, process.platform == 'win32' ? '%USERPROFILE%' : '~')
}

const devtoolsDebug = true
const shellDebug = process.env.SHELL_DEBUG

// folder the app was launched from
// for installed versions, this is the squirrel folder, not the folder containing resource.
let appDir = app.getAppPath()
console.log('Base appPath:', hideHome(appDir))
let isSquirrel = false
//added case insentivity flag
const appDirCheck =
  /^(?<base>.+?)[\\/](?<path>(?<squirrelpath>app-\d+\.\d+\.\d+[\\/])?resources[\\/]app\.asar)$/i.exec(
    appDir,
  )
if (!!appDirCheck) {
  appDir = appDirCheck.groups.base
  isSquirrel = !!appDirCheck.groups.squirrelpath
}
console.log(`${isSquirrel ? 'Running' : 'Not running'} via Squirrel.`)

// ~\AppData\Roaming in windows, or ~/.config in linux.
const appDataDir = app.getPath('userData')
const homeDataLocation = path.join(homePath, app.name)

// Read config.json from appDir first (inside .app/Contents) as a template,
// then determine dataPath and use dataPath/config.json as the real config.
// If the real config doesn't exist, copy from the template.
const cfgOpts = {}
if (app.commandLine.hasSwitch('config-path')) {
  let cfgPath = app.commandLine.getSwitchValue('config-path')
  console.log('User-provided config path:', cfgPath)
  if (!path.isAbsolute(cfgPath)) cfgPath = path.join(appDir, cfgPath)
  if (!path.extname(cfgPath)) cfgPath = path.join(cfgPath, 'config.json')
  cfgOpts.configPath = cfgPath
} else if (app.isPackaged) {
  cfgOpts.configPath = path.join(appDir, 'config.json')
} else {
  cfgOpts.globalConfigPath = true
  console.log('Using global config path.')
}

const preexisting = fsSync.existsSync(path.join(appDir, 'userdata'))
if (preexisting) console.log('Detected preexisting userdata at current app location.')

updateConfigDefaults({ isSquirrel, preexisting })

// Read template config from appDir to determine dataPath
const templateStore = new ConfigStore('damecon-browser', {}, cfgOpts)
populateConfigDefaults(templateStore.all, configSchema, () => {})

// "Next to the app": a damecon-data folder beside the app, i.e. beside the .app on macOS and beside
// the extracted app folder on Windows/Linux. Builds for both systems placed in one folder (e.g. on
// a USB drive) therefore share it. Older portable copies kept userdata inside the app folder.
const isMacBundle = process.platform === 'darwin' && /\.app[\\/]Contents$/i.test(appDir)
const appDirDataPath = isMacBundle
  ? path.join(path.dirname(path.dirname(appDir)), 'damecon-data')
  : app.isPackaged && !preexisting
    ? path.join(path.dirname(appDir), 'damecon-data')
    : appDir
// macOS runs quarantined apps from a random read-only copy, where damecon-data can't be found
const isTranslocated = /[\\/]AppTranslocation[\\/]/.test(appDir)

const readJson = (file) => {
  try {
    return JSON.parse(fsSync.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

// Where the data lives is decided, in order, by:
// 1. a portable damecon-data beside the app whose config chose "Next to the app", so the app
//    finds its data on any computer;
// 2. this computer's choice, kept in the default app data folder (it can't be stored in the data
//    folder it points to, nor in the macOS bundle, which signing seals and updates replace);
// 3. the template config in appDir, then the default.
const useLocator = !app.commandLine.hasSwitch('config-path')
const locatorPath = path.join(appDataDir, 'data-location.json')
const portable =
  useLocator && readJson(path.join(appDirDataPath, 'config.json'))?.app?.data?.location === 'appdir'
const locator = useLocator && !portable ? readJson(locatorPath) : null
const chosenLocation = portable
  ? 'appdir'
  : locator?.location ||
    templateStore.get('app.data.location') ||
    configSchema.app.data.location.default
const customPath = locator ? locator.customPath : templateStore.get('app.data.customPath')

// a custom folder that's gone falls back to the default rather than the app folder
const dataLocation =
  chosenLocation === 'custom' && !(customPath && fsSync.existsSync(customPath))
    ? 'appdata'
    : chosenLocation
const dataPath =
  {
    home: homeDataLocation,
    appdata: appDataDir,
    appdir: appDirDataPath,
    custom: customPath,
  }[dataLocation] || appDataDir

// Use dataPath/config.json as the real config location
if (app.isPackaged) {
  const realCfgPath = path.join(dataPath, 'config.json')
  if (!fsSync.existsSync(realCfgPath)) {
    // Copy template config to dataPath
    const dir = path.dirname(realCfgPath)
    if (!fsSync.existsSync(dir)) fsSync.mkdirSync(dir, { recursive: true })
    const templatePath = path.join(appDir, 'config.json')
    if (fsSync.existsSync(templatePath)) {
      fsSync.copyFileSync(templatePath, realCfgPath)
      console.log('Copied config.json to', hideHome(realCfgPath))
    }
  }
  cfgOpts.configPath = realCfgPath
  console.log('Config path:', hideHome(cfgOpts.configPath))
}

const configStore = new ConfigStore('damecon-browser', {}, cfgOpts)

const cfg = configStore.all
console.log('Populating defaults for config')
const configModified = populateConfigDefaults(cfg, configSchema, (...input) =>
  console.log(...input),
)

// config fixes
if (cfg.proxy.client.enable === 'false') cfg.proxy.client.enable = false // i'm stupid
if (typeof cfg.proxy.client.enable !== 'undefined') {
  cfg.proxy.enable = cfg.proxy.client.enable
  delete cfg.proxy.client.enable
}
if (!configSchema.proxy.mode.options.includes(cfg.proxy.mode)) {
  cfg.proxy.mode = configSchema.proxy.mode.default
  cfg.proxy.enable = false
}
delete cfg.proxy.method
delete cfg.window.style.theme // themes were dropped for the single mygo look
// back/forward/reload are always in the tab strip now
delete cfg.window.view.alwaysShowBack
delete cfg.window.view.alwaysShowForward
delete cfg.window.view.alwaysShowReload
// the address field lives in the active tab now, so there is no address bar to hide per site
delete cfg.window.view.hideAddressBarSites
delete cfg.proxy.client.httpsPort
// show the location actually in use (a choice saved only in this config never took effect)
cfg.app.data.location = dataLocation
if (dataLocation === 'custom') cfg.app.data.customPath = customPath
configStore.all = cfg // save with updated defaults

const saveDataLocation = () => {
  if (!useLocator) return
  const data = {
    location: configStore.get('app.data.location'),
    customPath: configStore.get('app.data.customPath'),
  }
  fsSync.mkdirSync(path.dirname(locatorPath), { recursive: true })
  fsSync.writeFileSync(locatorPath, JSON.stringify(data, null, 2))
}

const KC_GAME_HOST = /^w\d{2}[a-z]\.kancolle-server\.com$/

if (!configStore.get('window.behavior.occlusion'))
  app.commandLine.appendSwitch('disable-renderer-backgrounding')

//app.commandLine.appendSwitch('host-resolver-rules', 'MAP localhost 127.0.0.1') // wants to prefer IPv6 otherwise
app.commandLine.appendSwitch('allow-insecure-localhost')

const gpuConfig = configStore.get('window.gpu')
app.commandLine.appendSwitch(
  'force-gpu-mem-available-mb',
  Math.max(256, gpuConfig.availableMemoryMb),
)
if (gpuConfig.rasterization) app.commandLine.appendSwitch('force-gpu-rasterization')
if (gpuConfig.nativeBuffers) app.commandLine.appendSwitch('enable-native-gpu-memory-buffers')
if (gpuConfig.compositorResources)
  app.commandLine.appendSwitch('enable-gpu-memory-buffer-compositor-resources')
app.commandLine.appendSwitch('enable-experimental-web-platform-features')
// Since Chromium 120 (Electron 28) chrome-extension:// frames inside DevTools (KC3's panel)
// get a partitioned localStorage that KC3's background page can't see.
// Only the last --disable-features switch counts, so merge with any existing value.
const disabledFeatures = new Set(
  app.commandLine.getSwitchValue('disable-features').split(',').filter(Boolean),
)
disabledFeatures.add('ThirdPartyStoragePartitioning')
app.commandLine.appendSwitch('disable-features', [...disabledFeatures].join(','))

//app.userAgentFallback = app.userAgentFallback.replace(' Electron/' + process.versions.electron, '');
// Shorten 'Electron' so we can bypass Google's "Unsecure" browser block without losing version information
app.userAgentFallback = app.userAgentFallback.replace(' Electron/', ' Elec/')
console.log('User-Agent:', app.userAgentFallback)
const userDataPath = path.join(dataPath, 'userdata')
app.setPath('userData', userDataPath)

if (process.execPath.match(/(damecon(-browser)?|chrome)/)) {
  const currentPath = path.dirname(process.execPath)
  console.log('process.execPath', process.execPath)
  console.log('currentPath', currentPath)
} else {
  // app.commandLine.appendSwitch('proxy-server', '192.168.0.123:1235')
}

// https://www.electronforge.io/config/plugins/webpack#main-process-code
const SHELL_ROOT_DIR = path.join(__dirname, '../../')
const ROOT_DIR = path.join(__dirname, '../../../../')
const PATHS = {
  USERDATA: userDataPath,
  APPDATA: appDataDir,
  APPDIR: appDir,
  HOME: app.getPath('home'),
  WEBUI: app.isPackaged
    ? path.resolve(process.resourcesPath, 'ui')
    : path.resolve(SHELL_ROOT_DIR, 'browser', 'ui'),
  WORKERS: app.isPackaged
    ? path.resolve(process.resourcesPath, 'workers')
    : path.resolve(SHELL_ROOT_DIR, 'browser', 'workers'),
  PRELOAD: path.join(__dirname, '../renderer/browser/preload.js'),
  LOCAL_EXTENSIONS: path.join(dataPath, 'extensions'),
  KC3_EXTENSIONS: path.join(dataPath, 'extensions'),
  //KC3_EXTENSIONS: path.join(ROOT_DIR, 'ext_kc3kai'),
}

console.log(`Is packaged: ${app.isPackaged}`)
console.log(`SHELL_ROOT_DIR: ${SHELL_ROOT_DIR}`)
console.log(`ROOT_DIR: ${ROOT_DIR}`)
console.log(`PATHS:`, PATHS)

// only allow one instance to run for now
if (!app.requestSingleInstanceLock()) {
  app.quit()
  console.log("!! shouldn't see me !!")
}

let webuiExtensionId
let webuiUrl

let kc3ExtensionId
let kc3StartPageUrl
const KANCOLLE_PAGE_URL = 'https://play.games.dmm.com/game/kancolle'
let DMMPageUrl
let newTabUrl
let searchUrl
let errorUrl
let authUrl
let settingsUrl
let confirmCloseUrls = []

// whether host:port takes a TCP connection
const reachable = (host, port) =>
  new Promise((resolve) => {
    const socket = net.connect({ host, port: Number(port), timeout: 3000 })
    const done = (ok) => {
      socket.destroy()
      resolve(ok)
    }
    socket.once('connect', () => done(true))
    socket.once('timeout', () => done(false))
    socket.once('error', () => done(false))
  })

// Granted without asking: harmless for any page, and Chrome doesn't ask for them either
const SILENT_PERMISSIONS = [
  'fullscreen',
  'pointerLock',
  'keyboardLock',
  'clipboard-sanitized-write',
  'mediaKeySystem',
  // a frame asking to use its own cookies (Google sign-in on DMM's login page); third-party cookies
  // are allowed here anyway, so Chrome grants these without asking too
  'storage-access',
  'top-level-storage-access',
  // granted by default in Chrome too
  'background-sync',
  'background-fetch',
  'sensors',
  'payment-handler',
  'screen-wake-lock',
  'persistent-storage',
]
// What Chrome refuses an ordinary page without asking (installed or isolated web apps only)
const REFUSED_PERMISSIONS = ['system-wake-lock', 'periodic-background-sync', 'automatic-fullscreen']
// Extensions (KC3, the webui) declare their permissions in their manifest
const isTrustedPermission = (origin, permission) =>
  origin.startsWith('chrome-extension://') || SILENT_PERMISSIONS.includes(permission)
const originOf = (url) => {
  try {
    return new URL(url).origin
  } catch {
    return null
  }
}
const manifestExists = async (dirPath) => {
  if (!dirPath) return false
  const manifestPath = path.join(dirPath, 'manifest.json')
  try {
    return (await fs.stat(manifestPath)).isFile()
  } catch {
    return false
  }
}

if (isSquirrel) {
  // clear old versions
  if (configStore.get('app.update.removeOld')) {
    console.log('Removing previous versions.')
    const entries = fsSync.readdirSync(appDir)
    entries.forEach((entry) => {
      const match = entry.match(/^app-(?<version>\d+\.\d+\.\d+)$/)
      if (!match) return
      const version = match.groups.version
      if (version == app.getVersion()) return
      const entryPath = path.join(appDir, entry)
      const info = fsSync.statSync(entryPath)
      if (info.isFile()) return
      console.log('Removing', entry)
      try {
        fsSync.rmSync(entryPath, { recursive: true, force: true })
      } catch (error) {
        console.log(`Couldn't remove old version ${version}:`, error)
      }
    })
  }
}

const getParentWindowOfTab = (tab) => {
  switch (tab.getType()) {
    case 'window':
      return BrowserWindow.fromWebContents(tab)
    case 'browserView':
    case 'webview':
      return tab.getOwnerBrowserWindow()
    case 'backgroundPage':
      return BrowserWindow.getFocusedWindow()
    default:
      throw new Error(`Unable to find parent window of '${tab.getType()}'`)
  }
}

class TabbedBrowserWindow {
  constructor(options) {
    const self = this

    this.ready = new Promise((resolve) => {
      this.resolveReady = resolve
    })

    this.session = options.session || session.defaultSession
    this.extensions = options.extensions

    // Can't inheret BrowserWindow
    // https://github.com/electron/electron/issues/23#issuecomment-19613241
    this.window = new BrowserWindow(options.window)
    this.id = this.window.id

    self.initTabs(options)

    // load window chrome
    this.webContents = this.window.webContents
    this.webContents.on('did-finish-load', async () => {
      this.webContents.send('webui-message', {
        type: 'webui-init',
        meta: { windowId: this.id, allTabs: true },
        data: { windowId: this.window.id },
      })

      await this.ready

      if (!this.tabs.tabList.length) {
        queueMicrotask(async () => {
          for (const url of options.initialUrls) {
            const tab = this.tabs.create({ initialUrl: url })
            this.tabs.select(tab.id)
          }
        })
      }
    })
    this.webContents.loadURL(webuiUrl)
  }

  initTabs(options) {
    const self = this
    const tabsOpts = { newTabPageUrl: newTabUrl, searchPageUrl: searchUrl }
    this.tabs = new Tabs(this.window, tabsOpts)

    this.tabs.on('tab-created', function onTabCreated(tab) {
      //tab.loadURL(options.urls.newtab)

      // Track tab that may have been created outside of the extensions API.
      self.extensions.addTab(tab.webContents, tab.window)
    })

    this.tabs.on('tab-navigated', function onTabNavigated(tab, tabUrl) {
      //console.log(">> main.tabs.on('tab-navigated', tabsOpts)")
      if (
        (tabUrl === kc3StartPageUrl || tabUrl === DMMPageUrl) &&
        configStore.get('kc3kai.startup.openDevtools')
      ) {
        //delaying opening of devtools on initial tab load
        const startDevTools = async () => {
          const delaySeconds = configStore.get('kc3kai.startup.openDevtoolsDelay') || 0
          await delay(delaySeconds * 1000)
          tab.webContents.openDevTools({ activate: true })
        }
        startDevTools()
        //tab.webContents.openDevTools({ activate: true })
      }
    })

    this.tabs.on('tab-selected', function onTabSelected(tab) {
      //console.log(">> main.tabs.on('tab-selected', tabsOpts)")
      self.extensions.selectTab(tab.webContents)
    })

    this.tabs.on('tabs-hidden', function onTabsHidden(hidden) {
      //console.log(">> main.tabs.on('tabs-hidden', tabsOpts)")
      self.webContents.send('webui-message', {
        windowId: this.id,
        allTabs: true,
        message: 'tabs-hidden',
        value: hidden,
      })
    })
  }

  destroy() {
    this.tabs?.destroy()
    this.window?.destroy()
  }

  getFocusedTab() {
    return this.tabs.selected
  }
}

function logBytes(x, showAll = false) {
  if (!showAll && x[0] != 'rss') return
  console.log(x[0], x[1] / (1000.0 * 1000), 'MB')
}

function getMemory() {
  Object.entries(process.memoryUsage()).map((e) => logBytes(e))
}

class Browser extends EventEmitter {
  windows = []
  currentKc3ExtensionId = null
  kc3IsUpdating = false
  isProxyEnabled = false
  session = null
  closedTabUrls = []
  // `${origin} ${permission}` -> Promise<boolean> while asking, then boolean; kept until quit
  permissionDecisions = new Map()

  urls = {
    newtab: 'about:blank',
  }

  constructor() {
    super()
    //setInterval(getMemory, 1000)

    this.ready = new Promise((resolve) => {
      this.resolveReady = resolve
    })

    app.whenReady().then(this.init.bind(this))

    // Quit when the last window closes on every platform, including macOS (removes the Dock icon).
    app.on('window-all-closed', () => this.destroy())
    app.on('second-instance', () => {
      console.log(
        'Tried to open a second instance. Opening a new window in existing instance instead.',
      )
      this.createTabbedWindow({ initialUrls: [settingsUrl, newTabUrl] })
      /*
      const mainWindow = this.windows[0].window
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.show()
      */
    })

    app.on('web-contents-created', this.onWebContentsCreated.bind(this))

    // A site asking for HTTP authentication gets a prompt; Chromium remembers the answer until
    // quit. A proxy asking for it is left to fail, as proxy credentials aren't supported.
    app.on('login', (event, webContents, details, authInfo, callback) => {
      if (authInfo.isProxy) return
      event.preventDefault()
      this.promptLogin(webContents, details, authInfo).then((login) =>
        login ? callback(login.username, login.password) : callback(),
      )
    })
  }

  destroy() {
    app.quit()
  }

  async applyProxy() {
    const proxyCfg = configStore.get('proxy')
    this.isProxyEnabled = proxyCfg.enable
    const mode = proxyCfg.mode

    const simpleModes = ['http-proxy', 'socks5-proxy']
    const kccp = proxyCfg.kccp

    if (kccp.enable) {
      // KCCP only takes game servers; everything else keeps using the outer proxy
      const upstream = !this.isProxyEnabled
        ? 'DIRECT'
        : `${mode === 'socks5-proxy' ? 'SOCKS5' : 'PROXY'} ${proxyCfg.client.host}:${proxyCfg.client.port}`
      const pac =
        'function FindProxyForURL(url, host) {\n' +
        `  if (${KC_GAME_HOST}.test(host)) return "PROXY ${kccp.host}:${kccp.port}";\n` +
        `  return "${upstream}";\n` +
        '}\n'
      console.log(
        `Routing game servers through KCCP ${kccp.host}:${kccp.port}, others: ${upstream}`,
      )
      await this.session.setProxy({
        mode: 'pac_script',
        pacScript:
          'data:application/x-ns-proxy-autoconfig;base64,' + Buffer.from(pac).toString('base64'),
      })
    } else if (this.isProxyEnabled && simpleModes.includes(mode)) {
      const host = proxyCfg.client.host
      const port = proxyCfg.client.port
      // Chromium proxyRules format: socks5 needs scheme prefix, HTTP proxy uses host:port directly
      const proxyRules = mode === 'socks5-proxy' ? `socks5://${host}:${port}` : `${host}:${port}`
      console.log('Applying simple proxy settings:', mode, proxyRules)
      await this.session.setProxy({ mode: 'fixed_servers', proxyRules })
    } else {
      console.log('Clearing proxy settings')
      await this.session.setProxy({ mode: 'system' })
    }

    let proxyUrl = null
    if (this.isProxyEnabled && simpleModes.includes(mode)) {
      // socks5h: let the proxy resolve hostnames like Chromium does; socks5 would look them up locally
      const scheme = mode === 'socks5-proxy' ? 'socks5h' : 'http'
      proxyUrl = `${scheme}://${proxyCfg.client.host}:${proxyCfg.client.port}`
    }

    // Node requests in this process (the built-in KCCP's upstream fetches) use the outer proxy too
    const agent = !proxyUrl
      ? null
      : proxyUrl.startsWith('socks5')
        ? new SocksProxyAgent(proxyUrl)
        : new HttpsProxyAgent(proxyUrl)
    http.globalAgent = agent || defaultAgents.http
    https.globalAgent = agent || defaultAgents.https

    await this.syncInternalKccp()

    // Sync proxy settings to worker threads (for Node.js fetch)
    if (this.updateWorker) {
      this.updateWorker.postMessage({ type: 'set-proxy', data: { proxyUrl } })
    }
  }

  // Settings changes can call this concurrently; overlapping starts would leave an orphaned
  // KCCP holding the port, so run one at a time against the latest config.
  syncInternalKccp() {
    this.kccpSync = (this.kccpSync || Promise.resolve())
      .then(() => this.doSyncInternalKccp(configStore.get('proxy.kccp')))
      .catch((error) => console.error('Built-in KCCP failed to start:', error))
    return this.kccpSync
  }

  async doSyncInternalKccp(kccp) {
    const wanted = kccp.enable && kccp.mode === 'internal'
    const key = `${kccp.host}:${kccp.port}`
    if (this.kccpKey && (!wanted || this.kccpKey !== key)) {
      builtinKccp.stop()
      this.kccpKey = null
    }
    if (!wanted || this.kccpKey) return

    const dataDir = path.join(userDataPath, 'kccp')
    await builtinKccp.start({ host: kccp.host, port: kccp.port, dataDir })
    this.kccpKey = key
    console.log(`Built-in KCCP started on ${key}, data in ${hideHome(dataDir)}`)
  }

  tabMenuItems(wc) {
    return [
      new MenuItem({
        label: wc.isAudioMuted() ? 'Unmute tab' : 'Mute tab',
        click: () => {
          wc.setAudioMuted(!wc.isAudioMuted())
          // lets chrome.tabs.onUpdated report the new mutedInfo to the tab strip
          wc.emit('tab-updated')
        },
      }),
    ]
  }

  getFocusedWindow() {
    return this.windows.find((w) => w.window.isFocused()) || this.windows[0]
  }

  getWindowFromBrowserWindow(window) {
    return !window.isDestroyed() ? this.windows.find((w) => w.id === window.id) : null
  }

  getWindowFromWebContents(webContents) {
    let window

    if (this.popup && webContents === this.popup.browserWindow?.webContents) {
      window = this.popup.parent
    } else {
      window = getParentWindowOfTab(webContents)
    }

    return window ? this.getWindowFromBrowserWindow(window) : null
  }

  async init() {
    this.initSession()
    setLanguage(PATHS.WEBUI, configStore.get('app.language'))
    setupMenu(this)
    builtinKccp.init((type, data) => this.sendToAllWindows(type, data))

    // KCCP decrypts game traffic with its own CA; trust it for game servers only, never other hosts
    this.session.setCertificateVerifyProc((request, callback) => {
      const viaKccp = configStore.get('proxy.kccp.enable')
      callback(viaKccp && KC_GAME_HOST.test(request.hostname) ? 0 : -3)
    })

    // Electron grants every permission unless told otherwise; ask like Chrome does instead
    this.session.setPermissionRequestHandler(async (webContents, permission, callback, details) => {
      callback(await this.askPermission(permission, details.requestingUrl || webContents.getURL()))
    })
    this.session.setPermissionCheckHandler((webContents, permission, requestingOrigin) => {
      const origin = originOf(requestingOrigin)
      if (!origin) return false
      if (permission === 'fullscreen' && this.isSizeLocked()) return false
      if (isTrustedPermission(origin, permission)) return true
      if (REFUSED_PERMISSIONS.includes(permission)) return false
      return this.permissionDecisions.get(`${origin} ${permission}`) === true
    })
    ipcMain.on('mouse-navigate', (event, offset) => {
      const tab = this.windows
        .flatMap((w) => w.tabs.tabList)
        .find((t) => t.webContents === event.sender)
      if (tab && (offset === -1 || offset === 1)) this.navigateTab(tab.webContents, offset)
    })

    this.session.registerPreloadScript({
      id: 'shell-preload',
      type: 'frame',
      filePath: PATHS.PRELOAD,
    })

    this.extensions = new ElectronChromeExtensions({
      license: 'internal-license-do-not-use',
      session: this.session,

      createTab: async (details) => {
        //console.log('>> main.extensions.createTab()')
        await this.ready

        const parentWin =
          typeof details.windowId === 'number' &&
          this.windows.find((w) => w.id === details.windowId)

        if (!parentWin) {
          throw new Error(`Unable to find windowId=${details.windowId}`)
        }

        const tab = parentWin.tabs.create()

        if (details.url) tab.loadURL(details.url)
        if (typeof details.active === 'boolean' ? details.active : true)
          parentWin.tabs.select(tab.id)

        return [tab.webContents, tab.window]
      },
      selectTab: (tab, browserWindow) => {
        //console.log('>> main.extensions.selectTab()')
        const parentWin = this.getWindowFromBrowserWindow(browserWindow)
        parentWin?.tabs.select(tab.id)
      },
      beforeRemoveTab: (tab) => {
        if (!confirmCloseUrls.includes(tab.mainFrame.url)) return true
        return this.checkConfirmClose()
      },
      removeTab: (tab, browserWindow) => {
        //console.log('>> main.extensions.removeTab()')
        const parentWin = this.getWindowFromBrowserWindow(browserWindow)
        parentWin?.tabs.remove(tab.id)
        if (parentWin?.tabs.tabList.length === 0) {
          this.removeWindow(parentWin)
        }
      },

      createWindow: async (details) => {
        //console.log('>> main.extensions.createWindow()')
        await this.ready

        const newWin = this.createTabbedWindow({
          initialUrls: [settingsUrl, details.url],
        })
        // if (details.active) tabs.select(tab.id)
        return newWin.window
      },
      beforeRemoveWindow: (browserWindow) => {
        const tabWin = this.getWindowFromBrowserWindow(browserWindow)
        const confirmTab = tabWin.tabs.tabList.find((t) =>
          confirmCloseUrls.includes(t.webContents.mainFrame.url),
        )
        if (!confirmTab) return true
        return this.checkConfirmClose()
      },
      removeWindow: (browserWindow) => {
        this.removeWindow(browserWindow)
      },
    })

    // Display <browser-action-list> extension icons.
    ElectronChromeExtensions.handleCRXProtocol(this.session)

    this.extensions.on('browser-action-popup-created', (popup) => {
      // parent isn't set correctly, let's patch it
      //const focused = this.extensions.api.windows.getLastFocused()
      //const tabbedWin = this.windows.find((w) => w.window.id === focused.id)
      //popup.parent = tabbedWin.window
      this.popup = popup
    })

    // Allow extensions to override new tab page
    this.extensions.on('url-overrides-updated', (urlOverrides) => {
      if (urlOverrides.newtab) {
        this.urls.newtab = urlOverrides.newtab
      }
    })

    // extension containing window chrome UI
    const webuiExtension = await this.session.extensions.loadExtension(PATHS.WEBUI)
    webuiExtensionId = webuiExtension.id
    webuiUrl = `chrome-extension://${webuiExtensionId}/webui.html`

    // Wait for web store extensions to finish loading as they may change the
    // newtab URL.
    console.log('Initializing webstore system.')
    // the extension manager loads web store extensions itself, to skip disabled ones
    const storeExtensionsPath = path.join(app.getPath('userData'), 'Extensions')
    this.extensionManager = createExtensionManager({
      session: this.session,
      roots: { store: storeExtensionsPath, local: PATHS.LOCAL_EXTENSIONS },
      dataPath,
      managed: () => [webuiExtensionId, kc3ExtensionId],
    })
    await installChromeWebStore({
      session: this.session,
      extensionsPath: storeExtensionsPath,
      loadExtensions: false,
      async beforeInstall(details) {
        if (!details.browserWindow || details.browserWindow.isDestroyed()) return

        const title = t('Add “{name}”?', { name: details.localizedName })

        let message = `${title}`
        if (details.manifest.permissions) {
          const permissions = (details.manifest.permissions || []).join(', ')
          message += `\n\n${t('Permissions: {permissions}', { permissions })}`
        }

        const returnValue = await dialog.showMessageBox(details.browserWindow, {
          title,
          message,
          icon: details.icon,
          buttons: [t('Cancel'), t('Add Extension')],
        })

        return { action: returnValue.response === 0 ? 'deny' : 'allow' }
      },
    })

    console.log('Loading extensions')
    await this.extensionManager.load('store')
    //if (!app.isPackaged) {
    if (fsSync.existsSync(PATHS.LOCAL_EXTENSIONS)) {
      await this.extensionManager.load('local', {
        accept: (ext) => {
          console.log(`Checking extension ${ext.manifest.name}`)
          if (ext.manifest.name === 'uBlock Origin') {
            const version = ext.manifest.version.split('.').map((i) => parseInt(i))
            const v = [1, 47, 4]
            if ([0, 1].some((i) => version[i] > v[i])) {
              const notice = `${ext.manifest.name} versions above ${v.join('.')} may cause a severe memory leak and are currently unsupported.`
              console.error(notice)
              console.log(
                `${ext.manifest.name} version ${ext.manifest.version} will not be loaded.`,
              )
              return false
            }
          }
          return true
        },
      })
    }

    // theme handling
    const bright = configStore.get('window.style.brightness') || 'system'
    nativeTheme.themeSource = bright
    nativeTheme.on('updated', (ev) => {
      //console.log('nativeTheme.updated', ev)
    })

    // initial window creation
    const webuiBase = 'chrome-extension://' + webuiExtensionId
    newTabUrl = webuiBase + '/new-tab.html'
    settingsUrl = webuiBase + '/settings.html'
    searchUrl = webuiBase + '/search.html'
    errorUrl = webuiBase + '/error.html'
    authUrl = webuiBase + '/auth.html'

    const initialWindow = this.createTabbedWindow({
      initialUrls: [settingsUrl],
    })

    // Messages from webui/settings
    ipcMain.handle('webui-message', async (ev, meta, data) => {
      // The shell preload matches by path, so other extensions' background pages get window.ipc too.
      if (!ev.senderFrame?.url.startsWith(webuiBase + '/')) throw new Error('Forbidden')
      let result
      switch (meta.type) {
        case 'get-damecon-info':
          result = {
            version: `${app.getName()} v${app.getVersion()}`,
            paths: {
              home: homeDataLocation,
              app: appDirDataPath,
              appData: appDataDir,
              current: dataPath,
            },
            translocated: isTranslocated,
          }
          break
        case 'get-damecon-version':
          result = `${app.getName()} v${app.getVersion()}`
          break
        case 'get-config-item':
          result = configStore.get(data.key)
          break
        case 'get-config':
          result = configStore.all
          break
        case 'set-config-item':
          result = configStore.set(data.key, data.value)
          if (data.key.startsWith('app.data.')) {
            saveDataLocation()
          } else if (data.key.startsWith('proxy.')) {
            await this.applyProxy()
          } else if (data.key == 'kc3kai.update.channel') {
            if (kc3ExtensionId) this.session.extensions.removeExtension(kc3ExtensionId)
            await this.updateKc3IfScheduled()
          } else if (data.key === 'window.style.brightness') {
            nativeTheme.themeSource = data.value
          } else if (data.key === 'window.behavior.lockSize') {
            setupMenu(this)
            for (const w of this.windows) {
              this.applyWindowSizeLock(w.window)
              for (const tab of w.tabs.tabList)
                if (tab.webContents.isDevToolsOpened())
                  this.applyDevtoolsSizeLock(tab.webContents.devToolsWebContents)
            }
          } else if (data.key === 'app.language') {
            setLanguage(PATHS.WEBUI, data.value)
            setupMenu(this)
          } else if (data.key.startsWith('kc3kai.custom')) {
            const kc3Path = this.getKc3Path()
            await this.checkStartKc3(kc3Path)
          } else if (data.key == 'kancolle.forceCookieHack' && data.value == true) {
            this.applyCookieHack()
          }
          this.sendToAllWindows('config-saved', configStore.all)
          break
        case 'clear-cache':
          await this.session.clearCache()
          console.log('Cache cleared.')
          // an open game page keeps what it already loaded until it's reloaded
          result = { gameTabs: this.gameTabs().length }
          break
        case 'start-find-in-page':
          this.startFindInPage(data.tabId, data.searchInput, data.forward)
          break
        case 'close-find-in-page':
          this.setFindInPageVisible(data.tabId, false)
          break
        case 'kc3-doupdate':
          await this.updateKc3(configStore.get('kc3kai.update.channel'))
          break
        case 'kc3-get-isupdating':
          result = { isUpdating: this.kc3IsUpdating, channel: this.kc3UpdatingChannel }
          break
        case 'kccp':
          result = await builtinKccp.action(data.action, data)
          break
        case 'reload-failed-page': {
          const wc = ev.sender
          const errorPage = wc.navigationHistory.getActiveIndex()
          wc.once('did-navigate', () => wc.navigationHistory.removeEntryAtIndex(errorPage))
          wc.loadURL(data.url)
          break
        }
        case 'open-settings': {
          // from the error page: the settings page reads which page to show itself
          const win = this.windows.find((w) =>
            w.tabs.tabList.some((t) => t.webContents === ev.sender),
          )
          if (win) this.sendToWindow(win.id, 'webui-open-settings')
          break
        }
        case 'auth-response':
          this.loginPrompts.get(data.id)?.(data.cancel ? null : data)
          break
        case 'extensions':
          result = await this.extensionManager.action(
            data.action,
            data,
            BrowserWindow.getFocusedWindow(),
          )
          break
        case 'kc3-select-custom-location':
        case 'select-custom-data-location':
          const { canceled, filePaths } = await dialog.showOpenDialog({
            properties: ['openDirectory'],
            defaultPath: data?.defaultPath || undefined,
          })
          result = { canceled, filePaths }
          break
        case 'webui-init-complete':
          let initWin = this.windows.find((w) => w.window.id === meta.windowId)
          initWin.resolveReady()
          break
        case 'fit-game-to-window': {
          const fitTab = this.windows.find((w) => w.window.id === meta.windowId)?.tabs.selected
          if (fitTab && !this.isSizeLocked())
            console.log('Game zoom:', await zoomGameTab(fitTab.webContents))
          break
        }
        case 'webui-display-mode-changed': {
          // Tab bounds are window DIPs; webui sends its top bar height in CSS px.
          const layoutWin = this.windows.find((w) => w.window.id === meta.windowId)
          layoutWin?.tabs.updateLayout(
            Math.round(data.height * layoutWin.webContents.getZoomFactor()),
          )
          break
        }
        case 'webui-tab-context-menu':
          // picked up by the tab strip's own context-menu event, which adds the tab items
          this.tabMenuTarget = { tabId: data.tabId, at: Date.now() }
          break
        case 'webui-close-tab':
          //console.log('clicked tab X', data)
          this.confirmCloseTab(data.tabId)
          break
      }
      return result
    })

    await initialWindow.ready
    this.resolveReady()

    // set up kc3 update worker thread
    console.log('Starting KC3 update service')

    this.updateWorker = new updateWorker()
    this.updateWorker.on('message', this.handleWorkerMessage.bind(this))

    await this.applyProxy()
    await this.updateKc3IfScheduled()
  }

  async handleWorkerMessage(msg) {
    //console.log('main.js received message from KC3 update worker', msg)
    // msg: { type, data }
    if (!msg?.type)
      throw new Error('Messages sent from worker must be in the format { type, data }')
    switch (msg.type) {
      case 'status-kc3-is-updating':
        this.kc3IsUpdating = msg.data.isUpdating
        this.kc3UpdatingChannel = msg.data.channel
        this.sendToAllWindows(msg.type, msg.data)
        break
      case 'error-do-kc3-update':
      case 'update-process-started':
      case 'update-process-progress':
        this.sendToAllWindows(msg.type, msg.data)
        break
      case 'update-process-completed':
        this.sendToAllWindows(msg.type, msg.data)
        break
      case 'kc3-update-finished': {
        // Only a successful check counts for the schedule, so a failed one is retried next start.
        const { channel, ok, error } = msg.data
        if (ok && !channel.startsWith('custom'))
          configStore.set('kc3kai.update.time.' + channel, Date.now())
        if (!ok) this.sendToAllWindows('error-do-kc3-update', `KC3 update failed: ${error}`)
        const kc3Path = this.getKc3Path()
        if (kc3Path) await this.checkStartKc3(kc3Path)
        break
      }
      default:
        throw new Error(`Unknown message type ${msg.type}`)
    }
  }

  removeWindow(browserWindow) {
    const removingWin = this.windows.find((w) => w.id == browserWindow.id)

    const idx = this.windows.indexOf(removingWin)
    if (idx >= 0) this.windows.splice(idx, 1)

    if (removingWin?.window.isDestroyed() === false) removingWin.destroy()
  }

  sendToAllWindows(type, data) {
    if (!(this.windows?.length > 0)) return

    // windows seem to have trouble keeping themselves separated logically...
    this.windows.forEach((w) =>
      w.window.webContents.send('webui-message', {
        type,
        meta: { windowId: w.id, allTabs: true },
        data,
      }),
    )
  }

  sendToWindow(windowId, type, data) {
    if (!(this.windows?.length > 0)) return
    const window = this.windows.find((w) => w.id === windowId)
    if (!window) throw new Error(`No window present with ID ${windowId}`)
    window.window.webContents.send('webui-message', {
      type,
      meta: { windowId, allTabs: true },
      data,
    })
  }

  sendToTab(tabId, type, data) {
    if (!(this.windows?.length > 0)) return
    const window = this.windows.find((w) => w.tabs.tabList.some((t) => t.id == tabId))
    if (!window) throw new Error(`No window present containing tab ID ${tabId}`)
    const tab = window.tabs.tabList.find((t) => t.id == tabId)
    tab.webContents.send('webui-message', { type, meta: { windowId: window.id, tabId }, data })
  }

  initSession() {
    //console.log('>> main.initSession()')
    this.session = session.defaultSession

    if (configStore.get('kancolle.forceCookieHack')) {
      this.applyCookieHack()
    }

    this.session.cookies.on('changed', (event, cookie, cause, removed) => {
      if (!configStore.get('kancolle.forceCookieHack')) return
      // Every non-removal is an insert. Electron >= 41 reports it as 'inserted*', not 'explicit'.
      if (removed) return
      if (cookie.domain != '.dmm.com' || !cookie.name.startsWith('ck')) return
      //console.log(`Cookie ${removed ? 'removed' : 'changed'}: ${cookie.name} ; Cause: ${cause}`)
      this.interceptCookieUpdate({ cookie, cause, removed })
    })

    this.session.serviceWorkers.on('running-status-changed', (event) => {
      console.info(`service worker ${event.versionId} ${event.runningStatus}`)
    })

    if (shellDebug) {
      this.session.serviceWorkers.once('running-status-changed', () => {
        const tab = this.windows[0]?.getFocusedTab()
        if (tab) {
          tab.webContents.inspectServiceWorker()
        }
      })
    }
  }

  createTabbedWindow(options) {
    //console.log('>> main.createWindow()')
    const windowConfig = configStore.get('window')

    const newTabbedWindow = new TabbedBrowserWindow({
      ...options,
      //urls: this.urls,
      extensions: this.extensions,
      window: {
        width: windowConfig.state?.width || configSchema.window.state.width.default,
        height: windowConfig.state?.height || configSchema.window.state.height.default,
        frame: false,
        titleBarStyle: 'hidden',
        // centred on the 40px tab strip (webui.css #tabstrip)
        trafficLightPosition: { x: 14, y: 13 },
        // remove the min/max/close buttons so we can theme them
        /*titleBarOverlay: {
          height: 31,
          color: '#39375b',
          symbolColor: '#ffffff',
        },//*/
        webPreferences: {
          sandbox: true,
          nodeIntegration: false,
          nodeIntegrationInWorker: true,
          enableRemoteModule: false,
          contextIsolation: true,
          worldSafeExecuteJavaScript: true,
          backgroundThrottling: windowConfig.behavior.occlusion,
        },
        icon: path.join(__dirname, 'icon.ico'),
      },
    })

    newTabbedWindow.window.on('close', (ev) => {
      ev.preventDefault()
      const idx = this.windows.indexOf(newTabbedWindow)

      const confirmTab = newTabbedWindow.tabs.tabList.find((t) =>
        confirmCloseUrls.includes(t.webContents.mainFrame.url),
      )
      if (confirmTab) {
        const leave = this.checkConfirmClose()
        if (!leave) return
      }

      this.windows.splice(idx, 1)
      newTabbedWindow.destroy()
    })
    this.applyWindowSizeLock(newTabbedWindow.window)
    const onInput = (event, input) => this.handleShortcut(newTabbedWindow, event, input)
    newTabbedWindow.webContents.on('before-input-event', onInput)
    // a click released in a page, its DevTools or the find bar ends address editing in the webui
    const endAddressEditingOnClick = (webContents) =>
      webContents.on('before-mouse-event', (event, mouse) => {
        if (mouse.type === 'mouseUp' && this.windows.includes(newTabbedWindow))
          this.sendToWindow(newTabbedWindow.id, 'webui-stop-editing-address')
      })
    newTabbedWindow.tabs.on('tab-created', (tab) => {
      tab.webContents.on('before-input-event', onInput)
      tab.searchView.webContents.on('before-input-event', onInput)
      endAddressEditingOnClick(tab.webContents)
      endAddressEditingOnClick(tab.searchView.webContents)
      tab.webContents.on('devtools-opened', () =>
        endAddressEditingOnClick(tab.webContents.devToolsWebContents),
      )
      this.handlePageFailures(tab, newTabbedWindow.window)
    })
    newTabbedWindow.tabs.on('tab-destroyed', (tab, url) => {
      if (!url) return
      this.closedTabUrls.push(url)
      if (this.closedTabUrls.length > 25) this.closedTabUrls.shift()
    })
    newTabbedWindow.window.on('resize', () => {
      // WebContentsView has no setAutoResize
      newTabbedWindow.tabs.updateLayout()
      this.sendToWindow(newTabbedWindow.id, 'webui-display-mode', {
        mode: newTabbedWindow.window.isMaximized() ? 'maximized' : 'normal',
      })
      if (newTabbedWindow.window.isMaximized()) return
      const size = newTabbedWindow.window.getSize()
      try {
        configStore.set('window.state.width', size[0])
        configStore.set('window.state.height', size[1])
      } catch (error) {
        console.error('Failed to set window.state values during resize.')
      }
    })
    this.windows.push(newTabbedWindow)

    //* webui.html
    if (devtoolsDebug && shellDebug) {
      newTabbedWindow.webContents.openDevTools({ mode: 'detach' })
    } //*/

    return newTabbedWindow
  }

  createInitialWindow() {
    //console.log('>> main.createInitialWindow()')
    this.createTabbedWindow({
      initialUrls: [settingsUrl],
    })
  }

  windowOpenHandler(webContents, details) {
    switch (details.disposition) {
      case 'foreground-tab':
      case 'background-tab':
      case 'new-window': {
        queueMicrotask(() => {
          const sourceWin = this.getWindowFromWebContents(webContents)
          if (!sourceWin) return
          const opts = {}
          const tab = sourceWin.tabs.create(opts)
          if (
            shellDebug ||
            ((details.url == kc3StartPageUrl || details.url === DMMPageUrl) &&
              configStore.get('kc3kai.startup.openDevtools'))
          ) {
            //delaying opening of devtools on tab open
            const startDevTools = async () => {
              const delaySeconds = configStore.get('kc3kai.startup.openDevtoolsDelay') || 0
              await delay(delaySeconds * 1000)
              tab.webContents.openDevTools({ activate: true })
            }
            startDevTools()
            //tab.webContents.openDevTools({ activate: true })
          }

          // POST submission
          const loadOpts = {}
          if (details.referrer) loadOpts.httpReferrer = details.referrer
          if (details.postBody) {
            loadOpts.postData = details.postBody.data
            if (details.postBody.contentType)
              loadOpts.extraHeaders = `Content-Type: ${details.postBody.contentType}`
          }

          tab.loadURL(details.url, loadOpts)

          // extension popups don't auto-close when using window.open for whatever reason
          if (this.popup) {
            this.popup.destroy()
          }
        })

        return { action: 'deny' }
      }
      default:
        return { action: 'allow' }
    }
  }

  getNumericVersion() {
    // for version M.m.r
    // give a simple numeric version MMmmrr
    const version = app.getVersion().split('.').reverse()
    let numeric = 0
    for (let i = 0; i < version.length; i++) {
      numeric += version[i] * Math.pow(10, i * 2)
    }
    return numeric
  }

  devtoolsPolyfillJs = `
    (function() {
      window.open = function (url, name, features) {
        if (RMsg) {
          (new RMsg("service", "windowOpen", {url})).execute();
        }
        else console.error("Attempted to execute window.open, but the API is broken")
      }
    }());`

  alwaysActiveUpdateJs = `
    (function() {
      console.log("Running always-active injection.", document?.URL)

      Object.defineProperty(document, 'hidden', {
        value: false,
        configurable: false
      });
      Object.defineProperty(document, 'visibilityState', {
        value: 'visible',
        configurable: false
      });
    }());`

  // The game's init sets createjs's Ticker to 60 FPS (TIMEOUT mode). Raise it once, after that,
  // like Kantai3D does. Battles lower it briefly for hit-stop and restore what was set.
  gameFpsJs = (fps) => `
    (function() {
      const timer = setInterval(() => {
        const ticker = window.createjs?.Ticker
        if (ticker?.framerate !== 60) return
        ticker.framerate = ${fps}
        clearInterval(timer)
      }, 500)
    }());`

  // The game treats any mouse button as a click. A right click whose button-up reaches the page
  // before the context menu opens (e.g. a two-finger trackpad click) presses whatever is under it.
  gameLeftClickOnlyJs = `
    (function() {
      for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup'])
        addEventListener(type, (e) => { if (e.button > 0) e.stopImmediatePropagation() }, true)
    }());`

  canvasUpdateJs = `
    (function() {
      console.log("Running canvas preserveDrawingBuffer injection.", document?.URL)

      // Set preserveDrawingBuffer to true, so we can save canvas as image :)
      // Source from https://github.com/greggman/webgl-helpers/blob/master/webgl-force-preservedrawingbuffer.js
      if (typeof HTMLCanvasElement !== "undefined") {
        wrapGetContext(HTMLCanvasElement);
      }
      if (typeof OffscreenCanvas !== "undefined") {
        wrapGetContext(OffscreenCanvas);
      }

      function wrapGetContext(ContextClass) {
        const isWebGL = /webgl/i;

        ContextClass.prototype.getContext = function(origFn) {
          return function(type, attributes) {
            if (isWebGL.test(type)) {
              attributes = Object.assign({}, attributes || {}, {preserveDrawingBuffer: true});
            }
            return origFn.call(this, type, attributes);
          };
        }(ContextClass.prototype.getContext);
      }
    }());`

  applyCookieHack() {
    const playUrl = 'https://games.dmm.com'
    const kcUrl = 'https://play.games.dmm.com' // /game/kancolle
    const cookies = [
      [kcUrl, 'cklg', 'welcome', '.dmm.com', '/'],
      [kcUrl, 'cklg', 'welcome', '.dmm.com', '/netgame/'],
      [kcUrl, 'cklg', 'welcome', '.dmm.com', '/netgame_s/'],
      [kcUrl, 'cklg', 'welcome', '.dmm.com', '/play/'],
      [kcUrl, 'ckcy', '1', '.dmm.com', '/'],
      [kcUrl, 'ckcy', '1', '.dmm.com', '/netgame/'],
      [kcUrl, 'ckcy', '1', '.dmm.com', '/netgame_s/'],
      [kcUrl, 'ckcy', '1', '.dmm.com', '/play/'],
      //['ckcy', '1', 'www.dmm.com', '/'],
      //['ckcy', '1', 'osapi.dmm.com', '/'],
      //['ckcy', '1', 'log-netgame.dmm.com', '/'],
      [kcUrl, 'ckcy_remedied_check', 'ec_mrnhbtk', '.dmm.com', '/'],
    ]
    const expires = new Date(+new Date() + 31536e6) * 60 * 60 * 24 * 7

    cookies.forEach((c) => {
      const cookie = {
        url: c[0],
        name: c[1],
        value: c[2],
        domain: c[3],
        path: c[4],
        expirationDate: expires,
      }
      this.session.cookies.set(cookie)
    })

    console.log('DMM cookie hack applied.')
  }

  interceptCookieUpdate(changeInfo) {
    var nextYear = new Date()
    nextYear.setFullYear(nextYear.getFullYear() + 1)

    // CKCY force 1
    if (changeInfo.cookie.name == 'ckcy' && changeInfo.cookie.value != '1') {
      console.log('ckcy cookie changed, re-hacking it.')
      // console.log("CKCY=", changeInfo.cookie.value, changeInfo);
      this.session.cookies.set(
        {
          url: 'https://play.games.dmm.com',
          name: 'ckcy',
          value: '1',
          domain: '.dmm.com',
          expirationDate: Math.ceil(nextYear.getTime() / 1000),
          path: changeInfo.cookie.path,
        },
        function (cookie) {
          // console.log("ckcy cookie re-hacked", cookie);
        },
      )
    }

    // CKLG force welcome
    if (changeInfo.cookie.name == 'cklg' && changeInfo.cookie.value != 'welcome') {
      console.log('cklg cookie changed, re-hacking it.')
      // console.log("CKLG=", changeInfo.cookie.value, changeInfo);
      this.session.cookies.set(
        {
          url: 'https://play.games.dmm.com',
          name: 'cklg',
          value: 'welcome',
          domain: '.dmm.com',
          expirationDate: Math.ceil(nextYear.getTime() / 1000),
          path: changeInfo.cookie.path,
        },
        function (cookie) {
          // console.log("cklg cookie re-hacked", cookie);
        },
      )
    }

    // ckcy_remedied_check force?
    if (
      changeInfo.cookie.name == 'ckcy_remedied_check' &&
      changeInfo.cookie.value != 'ec_mrnhbtk'
    ) {
      console.log('ckcy_remedied_check cookie changed, re-hacking it.')
      // console.log("ckcy_remedied_check=", changeInfo.cookie.value, changeInfo);
      this.session.cookies.set(
        {
          url: 'https://play.games.dmm.com',
          name: 'ckcy_remedied_check',
          value: 'ec_mrnhbtk',
          domain: '.dmm.com',
          expirationDate: Math.ceil(nextYear.getTime() / 1000),
          path: changeInfo.cookie.path,
        },
        function (cookie) {
          // console.log("ckcy_remedied_check cookie re-hacked", cookie);
        },
      )
    }
  }

  // Same as the Network panel's record button. KC3 reads the game API through
  // chrome.devtools.network.onRequestFinished, which DevTools delivers whether or not the
  // Network panel keeps its own log, so turning it off only saves memory.
  applyDevtoolsNetworkLog(devtools) {
    const record = !!configStore.get('kc3kai.startup.devtoolsRecordNetworkLog')
    const apply = () =>
      devtools
        .executeJavaScript(
          `(async () => {
            const Common = await import('./core/common/common.js')
            for (let i = 0; i < 100; i++) {
              try {
                Common.Settings.Settings.instance().createSetting('network-log.record-log', true).set(${record})
                return true
              } catch {
                await new Promise((resolve) => setTimeout(resolve, 100)) // settings not created yet
              }
            }
            return false
          })()`,
        )
        .then((ok) => ok || console.error('DevTools network log setting not applied'))
        .catch((error) => console.error('Failed to set DevTools network log recording:', error))
    if (devtools.isLoading()) devtools.once('did-finish-load', apply)
    else apply()
  }

  // With the window size locked, docked DevTools can't be resized or zoomed either. The splitter
  // between the page and DevTools belongs to the DevTools frontend: it is the resizer of its
  // outermost split widget, which a style in that widget's shadow root switches off. DevTools zooms
  // itself (its own shortcuts, also forwarded from extension panels such as KC3's) through its
  // host's zoom calls, which do nothing while locked. Its toolbar buttons and shortcuts for element
  // picking, device mode, settings, the main menu (dock side) and closing are hidden or switched off.
  applyDevtoolsSizeLock(devtools) {
    const locked = this.isSizeLocked()
    const apply = () =>
      devtools
        .executeJavaScript(
          `(async () => {
            const Host = await import('./core/host/host.js')
            const host = Host.InspectorFrontendHost.InspectorFrontendHostInstance
            host.dameconZoom ??= { zoomIn: host.zoomIn, zoomOut: host.zoomOut, resetZoom: host.resetZoom }
            for (const [name, zoom] of Object.entries(host.dameconZoom))
              host[name] = ${locked} ? () => {} : zoom
            const locked = ${locked}
            // the actions behind those buttons, so their shortcuts (Cmd/Ctrl+Shift+M, C and D, F1)
            // do nothing either; opening and closing DevTools is the app menu's, and stays
            const UI = await import('./ui/legacy/legacy.js')
            const actions = UI.ActionRegistry.ActionRegistry.instance()
            // also the command menu, which reaches all of them, and the drawer (Esc), which squeezes
            // the panel above it
            for (const id of ['emulation.toggle-device-mode', 'elements.toggle-element-search', 'main.toggle-dock', 'settings.show', 'quick-open.show-command-menu', 'main.toggle-drawer'])
              if (actions.hasAction(id)) actions.getAction(id).setEnabled(!locked)
            // every element, shadow roots included, in document order
            const all = function* (root) {
              for (const el of root.querySelectorAll('*')) {
                yield el
                if (el.shadowRoot) yield* all(el.shadowRoot)
              }
            }
            const context = (el) => el.getAttribute('jslog')?.match(/context: ([^;]+)/)?.[1]
            for (let i = 0; i < 100; i++) {
              const elements = [...all(document)]
              const split = elements.find((el) =>
                el.shadowRoot?.querySelector('.shadow-split-widget-resizer'),
              )?.shadowRoot
              const menu = elements.find((el) => context(el) === 'main-menu')
              if (split && menu) {
                // the drawer's splitter too, should the drawer be open when the lock is set
                const drawer = UI.InspectorView.InspectorView.instance().drawerSplitWidget?.element.shadowRoot
                for (const root of [split, drawer].filter(Boolean)) {
                  root.getElementById('damecon-lock-size')?.remove()
                  if (locked) {
                    const style = document.createElement('style')
                    style.id = 'damecon-lock-size'
                    style.textContent = '.shadow-split-widget-resizer { pointer-events: none !important; }'
                    root.append(style)
                  }
                }
                // the toolbar buttons that change the page's size or where DevTools sits: picking an
                // element and device mode; settings, the main menu (dock side) and closing DevTools,
                // the Close beside the main menu (panels' own tabs have Close buttons too); and the
                // drawer's minimize and close, should it be open
                const buttons = elements
                  .filter((el) =>
                    ['elements.toggle-element-search', 'emulation.toggle-device-mode', 'settings.show', 'main-menu', 'minimize-drawer', 'close-drawer'].includes(context(el)),
                  )
                  .concat([...menu.parentNode.children].filter((el) => el.getAttribute('jslog')?.startsWith('Close')))
                for (const el of buttons) {
                  const host = el.getRootNode().host
                  const item = host?.tagName === 'DEVTOOLS-BUTTON' ? host : el
                  // the left toolbar holds just picking, device mode and a divider: hide it whole
                  const left = item.parentNode.classList?.contains('tabbed-pane-left-toolbar')
                  ;(left ? item.parentNode : item).style.display = locked ? 'none' : ''
                }
                // the error, warning and issue counters, which open the console or the Issues panel.
                // They come and go with what the page reports, in shadow roots made later, and
                // DevTools shows them again itself: one style sheet, adopted by the document and
                // every shadow root, those attached later too, hides them while locked
                if (!window.dameconLockSheet) {
                  const sheet = (window.dameconLockSheet = new CSSStyleSheet())
                  const adopt = (root) => {
                    if (!root.adoptedStyleSheets.includes(sheet))
                      root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet]
                  }
                  adopt(document)
                  for (const el of elements) if (el.shadowRoot) adopt(el.shadowRoot)
                  const attachShadow = Element.prototype.attachShadow
                  Element.prototype.attachShadow = function (...args) {
                    const root = attachShadow.apply(this, args)
                    adopt(root)
                    return root
                  }
                }
                window.dameconLockSheet.replaceSync(locked ? '[jslog^="Counter"] { display: none !important; }' : '')
                // and the item of the right toolbar that holds them, which would leave a gap
                for (const el of elements.filter((el) => el.getAttribute('jslog')?.startsWith('Counter'))) {
                  let item = el
                  while (item && !item.parentNode?.classList?.contains('tabbed-pane-right-toolbar'))
                    item = item.parentNode ?? item.host
                  if (item) item.style.display = locked ? 'none' : ''
                }
                // and the right toolbar's dividers, which would be left with nothing to divide
                for (const el of elements.filter((el) => el.classList?.contains('toolbar-divider') && el.parentNode?.classList?.contains('tabbed-pane-right-toolbar')))
                  el.style.display = locked ? 'none' : ''
                // the panel tabs were fitted to the toolbars as they were: fit them again
                dispatchEvent(new Event('resize'))
                return true
              }
              await new Promise((resolve) => setTimeout(resolve, 100)) // not built yet
            }
            return false
          })()`,
        )
        .then((ok) => ok || console.error('DevTools size lock not applied'))
        .catch((error) => console.error('Failed to apply the DevTools size lock:', error))
    if (devtools.isLoading()) devtools.once('did-finish-load', apply)
    else apply()
  }

  isSizeLocked() {
    return !!configStore.get('window.behavior.lockSize')
  }

  // Not resizable stops the user resizing and maximizing; minimum = maximum = the current size also
  // stops programmatic resizes such as chrome.windows.update, which KC3's fit button uses. Not
  // fullscreenable stops the menu's and the window button's fullscreen; a page asking for
  // fullscreen is refused in askPermission.
  applyWindowSizeLock(win) {
    const locked = this.isSizeLocked()
    const limit = () => {
      const [width, height] = locked ? win.getSize() : [0, 0]
      win.setMinimumSize(width, height)
      win.setMaximumSize(width, height)
    }
    // The order differs each way. On Windows setResizable snapshots the size constraints when
    // locking and restores the snapshot when unlocking, so it goes before the limits when locking:
    // after them, the snapshot is of the locked limits and unlocking puts them back (a resize cursor,
    // but WM_GETMINMAXINFO clamps every drag to the old size). On macOS a window whose minimum and
    // maximum size are equal can't be made resizable, so the limits go first when unlocking.
    if (locked) {
      win.setResizable(false)
      win.setMaximizable(false)
      limit()
    } else {
      limit()
      win.setResizable(true)
      win.setMaximizable(true)
    }
    win.setFullScreenable(!locked)
  }

  async onWebContentsCreated(event, webContents) {
    const browser = this
    const type = webContents.getType()
    const url = webContents.getURL()

    webContents.setBackgroundThrottling(configStore.get('window.behavior.occlusion'))

    webContents.on('devtools-opened', (e) => {
      const devtools = webContents.devToolsWebContents
      console.log('DevTools opened')
      devtools.on('did-create-window', (window, details) => {
        console.log('Window created', details)
      })
      this.applyDevtoolsNetworkLog(devtools)
      this.applyDevtoolsSizeLock(devtools)
    })

    //*
    const devToolsTypes = ['backgroundPage', 'remote']
    if (devtoolsDebug && shellDebug && devToolsTypes.includes(webContents.getType())) {
      webContents.openDevTools({ mode: 'detach', activate: true })
    } //*/

    webContents.setWindowOpenHandler((details) =>
      this.windowOpenHandler.bind(this)(webContents, details),
    )

    webContents.on('context-menu', async (event, params) => {
      let tabItems = []
      // On a tab, the menu's Back/Forward/Reload/Inspect act on that tab instead of the tab strip
      let menuTarget = webContents
      if (this.windows.some((w) => w.webContents === webContents)) {
        // the tab strip reports the clicked tab over IPC, which may land just after this event
        await delay(30)
        const target = this.tabMenuTarget
        this.tabMenuTarget = null
        const tab =
          target &&
          Date.now() - target.at < 1000 &&
          this.windows.flatMap((w) => w.tabs.tabList).find((t) => t.id == target.tabId)
        if (tab) {
          menuTarget = tab.webContents
          tabItems = this.tabMenuItems(menuTarget)
        }
      }

      const menu = buildChromeContextMenu({
        params,
        webContents: menuTarget,
        extensionMenuItems: this.extensions.getContextMenuItems(webContents, params),
        openLink: (url, disposition) => {
          const activeWin = this.getFocusedWindow()

          switch (disposition) {
            case 'new-window':
              this.createTabbedWindow({ initialUrls: [settingsUrl, url] })
              break
            default:
              const tab = activeWin.tabs.create()
              tab.loadURL(url)
          }
        },
      })

      if (tabItems.length) {
        menu.insert(0, new MenuItem({ type: 'separator' }))
        tabItems.reverse().forEach((item) => menu.insert(0, item))
      }
      menu.popup()
    })

    webContents.on('zoom-changed', (event, zoomDirection) => {
      if (this.isSizeLocked()) return
      //console.log(">> webContents.on('zoom-changed')", zoomDirection)
      var currentZoom = webContents.getZoomFactor()
      const isWebui = webContents.mainFrame.url == webuiUrl
      let increment = isWebui ? 0.1 : 0.2
      let min = isWebui ? 0.5 : 0.2
      let max = isWebui ? 1.5 : 2.0

      if (zoomDirection === 'in') {
        webContents.zoomFactor = Math.min(max, currentZoom + increment)
      }
      if (zoomDirection === 'out') {
        webContents.zoomFactor = Math.max(min, currentZoom - increment)
      }
    })

    webContents.on('will-prevent-unload', (event) => {
      if (this.checkConfirmClose()) event.preventDefault()
    })

    // Inject canvas getContext interception so we can copy/save canvas contents as an image
    webContents.on(
      'did-frame-navigate',
      (
        event,
        url,
        httpResponseCode,
        httpStatusText,
        isMainFrame,
        frameProcessId,
        frameRoutingId,
      ) => {
        const frame = webFrameMain.fromId(frameProcessId, frameRoutingId)
        // Electron >= 33 may hand back no frame or a detached one
        if (!frame || frame.detached) return
        const isDevTools = url.startsWith('devtools:')
        const isDevToolsPanel = frame.parent?.url.startsWith('devtools:')
        const isCustomDevtoolsPanel = url.startsWith('chrome-extension:') && isDevToolsPanel
        frame.executeJavaScript(this.alwaysActiveUpdateJs)
        // {preserveDrawingBuffer: true} for canvas getContext
        const skip = ['devtools:', 'about:']
        if (!skip.some((s) => url.startsWith(s))) frame.executeJavaScript(this.canvasUpdateJs)
        if (isCustomDevtoolsPanel) frame.executeJavaScript(this.devtoolsPolyfillJs)
        if (KC_GAME_HOST.test(new URL(url).hostname)) {
          frame.executeJavaScript(this.gameLeftClickOnlyJs)
          const fps = Number(configStore.get('kancolle.fps'))
          if (fps > 60) frame.executeJavaScript(this.gameFpsJs(fps))
        }
      },
    )
  }

  async askPermission(permission, url) {
    const origin = originOf(url)
    if (!origin) return false
    // a page going fullscreen would resize the game while the window size is locked
    if (permission === 'fullscreen' && this.isSizeLocked()) return false
    if (isTrustedPermission(origin, permission)) return true
    if (REFUSED_PERMISSIONS.includes(permission)) return false
    const key = `${origin} ${permission}`
    if (!this.permissionDecisions.has(key)) {
      const parent = BrowserWindow.getFocusedWindow()
      const options = {
        type: 'question',
        buttons: [t('Block'), t('Allow')],
        defaultId: 0,
        cancelId: 0,
        title: t('Permission request'),
        message: t('{origin} wants to use: {permission}', { origin, permission }),
      }
      const asking = (
        parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options)
      ).then(({ response }) => response === 1)
      this.permissionDecisions.set(key, asking)
      this.permissionDecisions.set(key, await asking)
    }
    return await this.permissionDecisions.get(key)
  }

  // A page that fails to load or whose renderer crashes gets an error page with Reload instead of
  // staying blank; a hung one asks whether to wait or reload, as Chrome does. So does the game's own
  // frame (in DMM's or KC3's page): Electron leaves a failed frame blank, and the page is no use
  // without it. Other frames are left alone, as Chrome does.
  //
  // DMM's game page can also come from the cache while the proxy is down, and then stays blank as
  // its scripts fail. Watching requests for that (session.webRequest) would take webRequest away
  // from extensions, KC3's DMM customisation among them, so the proxy is checked instead.
  handlePageFailures(tab, window) {
    const wc = tab.webContents
    // in place of the failed page, so Back goes to the one before it rather than to a blank page
    // that would only fail again
    const showError = (params) => {
      const failed = wc.navigationHistory.getActiveIndex()
      wc.once('did-navigate', () => wc.navigationHistory.removeEntryAtIndex(failed))
      wc.loadURL(`${errorUrl}?${new URLSearchParams(params)}`)
    }
    wc.on('did-fail-load', (event, code, description, url, isMainFrame) => {
      // -3 (ERR_ABORTED) is a navigation stopped or replaced by another, not a failure
      if (code === -3) return
      const game = !isMainFrame && KC_GAME_HOST.test(URL.parse(url)?.hostname ?? '')
      if (!isMainFrame && !game) return
      // Reload goes back to the page, not to the frame
      showError({
        kind: 'load',
        url: isMainFrame ? url : wc.getURL(),
        detail: `${description} (${code})`,
        ...this.failedProxy(code, url),
      })
    })
    wc.on('did-finish-load', async () => {
      const url = wc.getURL()
      if (!DMMPageUrl || !url.startsWith(DMMPageUrl)) return
      const proxy = this.gameProxy()
      if (!proxy || (await reachable(proxy.host, proxy.port))) return
      if (wc.isDestroyed() || wc.getURL() !== url) return
      showError({
        kind: 'load',
        url,
        detail: '',
        proxy: proxy.proxy,
        address: `${proxy.host}:${proxy.port}`,
      })
    })
    wc.on('render-process-gone', (event, { reason }) => {
      if (tab.reloadingHungPage) tab.reloadingHungPage = false
      else if (reason !== 'clean-exit')
        showError({ kind: 'crash', url: wc.getURL(), detail: reason })
    })
    wc.on('unresponsive', async () => {
      const recovered = new AbortController()
      const onResponsive = () => recovered.abort()
      wc.once('responsive', onResponsive)
      const { response } = await dialog.showMessageBox(window, {
        type: 'warning',
        message: t("This page isn't responding"),
        detail: wc.getURL(),
        buttons: [t('Wait'), t('Reload')],
        defaultId: 0,
        cancelId: 0,
        signal: recovered.signal,
      })
      if (wc.isDestroyed()) return
      wc.off('responsive', onResponsive)
      if (response !== 1) return
      tab.reloadingHungPage = true
      wc.forcefullyCrashRenderer()
      wc.reload()
    })
  }

  // tabs showing the game: DMM's game page or KC3Kai's
  gameTabs() {
    const isGame = (url) =>
      url.startsWith(KANCOLLE_PAGE_URL) || (kc3StartPageUrl && url.startsWith(kc3StartPageUrl))
    return this.windows
      .flatMap((w) => w.tabs.tabList)
      .filter((tab) => isGame(tab.webContents.getURL()))
  }

  // the proxy the game servers are reached through, if any: KCCP while it is on, otherwise the one on
  // the Proxy page
  gameProxy() {
    const proxy = configStore.get('proxy')
    if (proxy.kccp.enable) return { proxy: 'kccp', host: proxy.kccp.host, port: proxy.kccp.port }
    if (proxy.enable) return { proxy: 'proxy', host: proxy.client.host, port: proxy.client.port }
  }

  // For an error connecting to a proxy, the proxy that was in the way: KCCP for the game servers
  // while it is on, otherwise the one on the Proxy page
  failedProxy(code, url) {
    const PROXY_ERRORS = [
      -111, // ERR_TUNNEL_CONNECTION_FAILED
      -120, // ERR_SOCKS_CONNECTION_FAILED
      -122, // ERR_SOCKS_CONNECTION_HOST_UNREACHABLE
      -130, // ERR_PROXY_CONNECTION_FAILED
    ]
    if (!PROXY_ERRORS.includes(code)) return {}
    const proxy = configStore.get('proxy')
    if (proxy.kccp.enable && KC_GAME_HOST.test(URL.parse(url)?.hostname ?? ''))
      return { proxy: 'kccp', address: `${proxy.kccp.host}:${proxy.kccp.port}` }
    if (proxy.enable)
      return { proxy: 'proxy', address: `${proxy.client.host}:${proxy.client.port}` }
    return {}
  }

  loginPrompts = new Map()
  loginPromptCount = 0
  promptLogin(webContents, details, authInfo) {
    const parent =
      this.windows.find((w) => w.tabs.tabList.some((t) => t.webContents === webContents))?.window ??
      BrowserWindow.getFocusedWindow()
    const id = ++this.loginPromptCount
    const params = new URLSearchParams({
      id,
      origin: new URL(details.url).origin,
      realm: authInfo.realm || '',
    })
    const prompt = new BrowserWindow({
      parent,
      modal: true,
      width: 380,
      height: 300,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      show: false,
      title: t('Sign in'),
    })
    prompt.loadURL(`${authUrl}?${params}`)
    prompt.once('ready-to-show', () => prompt.show())
    return new Promise((resolve) => {
      const answer = (login) => {
        this.loginPrompts.delete(id)
        if (!prompt.isDestroyed()) prompt.destroy()
        resolve(login)
      }
      this.loginPrompts.set(id, answer)
      prompt.on('closed', () => this.loginPrompts.get(id)?.(null))
    })
  }

  // Back/forward from shortcuts and mouse side buttons; leaving the game page asks like closing it does
  navigateTab(webContents, offset) {
    const history = webContents.navigationHistory
    if (offset < 0 ? !history.canGoBack() : !history.canGoForward()) return
    if (confirmCloseUrls.includes(webContents.mainFrame.url) && !this.checkConfirmClose()) return
    if (offset < 0) history.goBack()
    else history.goForward()
  }

  // shortcut: reopens the URL only, not the tab's back/forward history
  reopenClosedTab(win) {
    const url = this.closedTabUrls.pop()
    if (!url) return
    const tab = win.tabs.create({ initialUrl: url })
    win.tabs.select(tab.id)
  }

  checkConfirmClose() {
    if (!configStore.get('window.behavior.confirmCloseGamePage')) return true
    const choice = dialog.showMessageBoxSync({
      type: 'question',
      buttons: [t('Leave'), t('Stay')],
      title: t('Do you want to leave this site?'),
      message: t('Changes you made may not be saved.'),
      defaultId: 0,
      cancelId: 1,
    })
    return choice === 0
  }

  // Window-level shortcuts for a window's webui, tab and find-bar webContents. Not globalShortcut:
  // on Wayland (native by default since Electron 38) that goes through the desktop portal, which
  // needs a .desktop identity and may prompt or refuse.
  handleShortcut(win, event, input) {
    const tab = win.getFocusedTab()
    if (input.type !== 'keyDown' || !tab) return
    const isMac = process.platform === 'darwin'
    // ponytail: physical key positions (input.code); use input.key if non-QWERTY layouts need it
    const accelerator = [
      (isMac ? input.meta : input.control) && 'CmdOrCtrl',
      (isMac ? input.control : input.meta) && 'Super',
      input.alt && 'Alt',
      input.shift && 'Shift',
      input.code.replace(/^Key/, ''),
    ]
      .filter(Boolean)
      .join('+')
    // Cmd/Ctrl+1–8 select that tab, 9 the last, as in Chrome; the webui knows the strip's order
    const tabNumber = accelerator.match(/^CmdOrCtrl\+Digit([1-9])$/)
    if (tabNumber) {
      this.sendToWindow(win.id, 'webui-select-tab-number', { number: Number(tabNumber[1]) })
      event.preventDefault()
      return
    }
    switch (accelerator) {
      case 'CmdOrCtrl+T':
        win.tabs.create()
        break
      case 'CmdOrCtrl+N':
        this.createTabbedWindow({ initialUrls: [settingsUrl, newTabUrl] })
        break
      case 'CmdOrCtrl+R':
      case 'F5':
        tab.webContents.reload()
        break
      case 'CmdOrCtrl+Shift+R':
      case 'CmdOrCtrl+F5':
        tab.webContents.reloadIgnoringCache()
        break
      case 'CmdOrCtrl+W':
      case 'CmdOrCtrl+F4':
        this.confirmCloseTab(tab.id)
        break
      case 'F3':
      case 'CmdOrCtrl+F':
        this.setFindInPageVisible(tab.id, true)
        break
      case 'Escape':
        // only while the find bar is open; otherwise pages and the address field need Escape
        if (!tab.searchVisible) return
        this.setFindInPageVisible(tab.id, false)
        break
      case 'Alt+D':
      case 'CmdOrCtrl+L':
        this.focusAddressBar(tab.id)
        break
      case 'CmdOrCtrl+Tab':
        this.nextTab(tab.id)
        break
      case isMac ? 'CmdOrCtrl+BracketLeft' : 'Alt+ArrowLeft':
        this.navigateTab(tab.webContents, -1)
        break
      case isMac ? 'CmdOrCtrl+BracketRight' : 'Alt+ArrowRight':
        this.navigateTab(tab.webContents, 1)
        break
      case 'CmdOrCtrl+Shift+T':
        this.reopenClosedTab(win)
        break
      case 'CmdOrCtrl+Shift+Tab':
        this.prevTab(tab.id)
        break
      default:
        return
    }
    event.preventDefault()
  }

  confirmCloseTab(tabId) {
    const parentWin = this.windows.find((w) => w.tabs.tabList.some((t) => t.id == tabId))
    const tab = parentWin.tabs.tabList.find((t) => t.id == tabId)
    if (parentWin.tabs.tabList.length > 1 && tab.webContents.mainFrame.url === settingsUrl) {
      return
    }
    let leave = true
    // add other URLs requiring confirmation here
    if (confirmCloseUrls.includes(tab.webContents.mainFrame.url)) {
      leave = this.checkConfirmClose()
    }
    if (leave) parentWin.tabs.remove(tab.id)
    //if (!parentWin.tabs.tabList.length)
    //this.removeWindow(parentWin.window)
  }

  focusAddressBar(tabId) {
    const parentWin = this.windows.find((w) => w.tabs.tabList.some((t) => t.id == tabId))
    const tab = parentWin.tabs.tabList.find((t) => t.id == tabId)
    const url = tab?.url || tab?.webContents.mainFrame.url
    if (url == settingsUrl) return

    parentWin.webContents.focus()
    this.sendToWindow(parentWin.id, 'webui-focus-addressbar')
  }

  prevTab(tabId) {
    const parentWin = this.windows.find((w) => w.tabs.tabList.some((t) => t.id == tabId))
    if (parentWin.tabs.tabList.length <= 1) return
    let tabIdx = parentWin.tabs.tabList.findIndex((t) => t.id == tabId) - 1
    if (tabIdx < 1) tabIdx = parentWin.tabs.tabList.length - 1
    parentWin.tabs.select(parentWin.tabs.tabList[tabIdx].id)
  }
  nextTab(tabId) {
    const parentWin = this.windows.find((w) => w.tabs.tabList.some((t) => t.id == tabId))
    if (parentWin.tabs.tabList.length <= 1) return
    let tabIdx = parentWin.tabs.tabList.findIndex((t) => t.id == tabId) + 1
    if (tabIdx >= parentWin.tabs.tabList.length) tabIdx = 1
    parentWin.tabs.select(parentWin.tabs.tabList[tabIdx].id)
  }

  setFindInPageVisible(tabId, visible) {
    const parentWin = this.windows.find((w) => w.tabs.tabList.some((t) => t.id == tabId))
    const tab = parentWin.tabs.tabList.find((t) => t.id == tabId)

    tab.setFindInPageVisible(visible)
  }
  startFindInPage(tabId, searchInput, forward) {
    const parentWin = this.windows.find((w) => w.tabs.tabList.some((t) => t.id == tabId))
    const tab = parentWin.tabs.tabList.find((t) => t.id == tabId)

    tab.findInPage(searchInput, forward)
  }

  getKc3Path() {
    const currentChannel = configStore.get('kc3kai.update.channel')
    let kc3Path
    if (currentChannel.startsWith('custom'))
      kc3Path = configStore.get(`kc3kai.${currentChannel}Location`)
    else kc3Path = path.join(PATHS.KC3_EXTENSIONS, 'kc3kai-' + currentChannel)
    return kc3Path
  }

  async updateKc3IfScheduled() {
    // update if configured schedule warrants it
    const currentChannel = configStore.get('kc3kai.update.channel')
    const canUpdate = !currentChannel.startsWith('custom')
    const lastUpdated = configStore.get('kc3kai.update.time.' + currentChannel)
    const schedule = configStore.get('kc3kai.update.schedule')
    const autoUpdate = configStore.get('kc3kai.update.auto')
    const scheduleMap = {
      startup: 0,
      daily: 1,
      weekly: 7,
      manual: 999999,
    }
    let doUpdate = false
    if (canUpdate && autoUpdate && (!lastUpdated || scheduleMap[schedule] >= 0)) {
      if (!lastUpdated) doUpdate = true
      else {
        let date = new Date(lastUpdated)
        date.setDate(date.getDate() + scheduleMap[schedule])
        doUpdate = date < new Date()
        console.log('Next KC3 update scheduled for ', date)
      }
    }

    if (doUpdate) {
      await delay(1000)
      await this.updateKc3(currentChannel)
    } else {
      const kc3Path = this.getKc3Path()
      await this.checkStartKc3(kc3Path)
    }
  }

  async updateKc3(channel) {
    this.updateWorker.postMessage({
      type: 'do-kc3-update',
      data: { path: PATHS.KC3_EXTENSIONS, channel },
    })
  }

  async checkStartKc3(kc3Path) {
    if (!!this.currentKc3ExtensionId) {
      this.windows.forEach((w) => w.tabs.removeExtensionTabs(this.currentKc3ExtensionId))
    }

    if (!kc3Path) {
      console.log('No kc3 path defined.')
      return
    }

    const kc3SrcPath = path.join(kc3Path, 'src')
    if (fsSync.existsSync(kc3SrcPath)) kc3Path = kc3SrcPath
    console.log('Searching for KC3Kai in', hideHome(kc3Path))

    // once we're updated and kc3 is loaded, remove the default new tab page
    // and open the kc3 start page + strat room

    if (!fsSync.existsSync(kc3Path)) {
      console.error(`Unable to find KC3 in ${hideHome(kc3Path)}.`)
      console.log("Please open the KC3Kai section and click 'Check for updates & reload'.")
      return
    }

    let kc3
    try {
      pinKc3Id(kc3Path, configStore.get('kc3kai.update.channel'))
      kc3 = await this.session.extensions.loadExtension(kc3Path)
    } catch (error) {
      console.error(
        `Unable to load KC3 from ${hideHome(kc3Path)}. It may need to be installed/updated.`,
      )
      console.error(error)
      return
    }
    console.log('KC3Kai loaded! ID: ', kc3.id)

    // open KC3 start page
    kc3ExtensionId = kc3.id
    this.currentKc3ExtensionId = kc3ExtensionId

    kc3StartPageUrl = 'chrome-extension://' + kc3ExtensionId + '/pages/game/direct.html'
    //DMMPageUrl = 'https://www.dmm.com/netgame/social/-/gadgets/=/app_id=854854/'
    DMMPageUrl = KANCOLLE_PAGE_URL
    confirmCloseUrls = [DMMPageUrl]
    let startTab

    // TODO: remove cases for old config keys
    if (configStore.get('kc3kai.startup.openStartPage')) {
      configStore.delete('kc3kai.startup.openStartPage')
      configStore.set('kc3kai.startup.gamePage', 'kc3')
    }
    if (configStore.get('kc3kai.startup.openDMMPage')) {
      configStore.delete('kc3kai.startup.openDMMPage')
      configStore.set('kc3kai.startup.gamePage', 'dmm')
    }

    const currentWin = this.getFocusedWindow()

    switch (configStore.get('kc3kai.startup.gamePage')) {
      case 'kc3':
        startTab = currentWin.tabs.create({ initialUrl: kc3StartPageUrl })
        break
      case 'dmm':
        startTab = currentWin.tabs.create({ initialUrl: DMMPageUrl })
        break
    }

    const kc3StratRoomUrl = 'chrome-extension://' + kc3ExtensionId + '/pages/strategy/strategy.html'
    if (configStore.get('kc3kai.startup.openStratRoom')) {
      const stratRoomTab = currentWin.tabs.create({ initialUrl: kc3StratRoomUrl })
      startTab = startTab || stratRoomTab
    }

    if (startTab) currentWin.tabs.select(startTab.id)
  }
}

//module.exports = Browser
export default Browser
