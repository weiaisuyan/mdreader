import { watch } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { app, BrowserWindow, dialog, screen, shell, webContents } from 'electron'
import fs from 'fs-extra'
import configUtil from '../../data/configUtil.js'
import recent from '../../data/recent.js'
import tabGroup from '../../data/tabGroup.js'
import windowStateStore from '../../data/windowState.js'
import { WINDOW_ICON_PATH } from '../appIconUtil.js'
import sendUtil from '../channel/sendUtil.js'
import commonUtil from '../commonUtil.js'
import fileWatchUtil from '../fileWatchUtil.js'
import resourceFileUtil from '../resourceFileUtil.js'
import { resolveLanguagePreference } from '../systemLocaleUtil.js'
import { isDevServerMode } from '../webSourceUtil.js'
import { applyNativeFrameAppearance, ensureWindowCaptionStyle } from '../windowStyleUtil.js'
import {
  appendMarkdownExtension,
  isMarkdownFilePath,
  MARKDOWN_FILE_EXTENSION_LIST,
  resolveDocumentOpenPath,
  toComparableDocumentPath,
} from './documentOpenTargetUtil.js'
import {
  createBoundFileSession,
  createDraftSession,
  createRecentMissingSession,
} from './documentSessionFactory.js'
import {
  getDocumentSessionRuntime,
} from './documentSessionRuntime.js'
import { deriveDocumentSnapshot } from './documentSnapshotUtil.js'
import { createExternalWatchBridge } from './externalWatchBridge.js'
import { createRebindGuard } from './rebindGuardUtil.js'
import { resolveNextActiveSessionId } from './tabCloseMathUtil.js'
import { createWindowHostStateStore } from './windowHostStateStore.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

const MISSING_PATH_REASON = {
  OPEN_TARGET_MISSING: 'open-target-missing',
}

const OPEN_CURRENT_WINDOW_SWITCH_POLICY_SET = new Set([
  'direct-switch',
  'save-before-switch',
  'discard-switch',
  // 在当前标签里打开：新文档顶替当前标签，旧标签在切换成功后关闭。
  'replace-active',
])

const REQUIRED_WINDOW_REGISTRY_METHODS = [
  'registerWindow',
  'unregisterWindow',
  'bindSession',
  'getSessionIdByWindowId',
  'getWindowById',
  'getAllWindows',
]

let activeWindowRegistry = null
const hostStateStore = createWindowHostStateStore()
const windowLifecycleService = {}
// 最近一次获得焦点的编辑窗口。
// 系统级“双击文件 / 第二实例”没有发起窗口，只能靠这个记录决定该把新标签开在哪个窗口里；
// 进程重启或窗口全部关闭后自然失效，读取时会再校验存活。
let lastActiveEditorWindowId = null

function assertWindowRegistryContract(registry) {
  if (!registry || typeof registry !== 'object') {
    throw new TypeError('windowLifecycleService.configure 需要有效的 windowRegistry')
  }

  const missingMethod = REQUIRED_WINDOW_REGISTRY_METHODS.find((methodName) => {
    return typeof registry[methodName] !== 'function'
  })
  if (missingMethod) {
    throw new TypeError(`windowRegistry 缺少必要方法: ${missingMethod}`)
  }
}

export function configureWindowLifecycleService({ registry } = {}) {
  assertWindowRegistryContract(registry)

  if (activeWindowRegistry && activeWindowRegistry !== registry) {
    throw new Error('windowLifecycleService 已绑定其他 windowRegistry，不能静默切换')
  }

  activeWindowRegistry = registry
  return windowLifecycleService
}

function getWindowRegistry() {
  if (!activeWindowRegistry) {
    throw new Error('windowLifecycleService 尚未配置 windowRegistry')
  }
  return activeWindowRegistry
}

function getOptionalWindowRegistry() {
  return activeWindowRegistry
}

function normalizeWindowId(windowId) {
  if (typeof windowId === 'number' && Number.isFinite(windowId)) {
    return String(windowId)
  }

  if (typeof windowId === 'string' && windowId.trim() !== '') {
    return windowId.trim()
  }

  return null
}

function getRegistrySessionId(windowId) {
  const normalizedWindowId = normalizeWindowId(windowId)
  if (!normalizedWindowId) {
    return null
  }

  return getOptionalWindowRegistry()?.getSessionIdByWindowId?.(normalizedWindowId) || null
}

function getRegistryWindow(windowId) {
  const normalizedWindowId = normalizeWindowId(windowId)
  if (!normalizedWindowId) {
    return null
  }

  return getOptionalWindowRegistry()?.getWindowById?.(normalizedWindowId) || null
}

function getHostWindowState(windowId) {
  const normalizedWindowId = normalizeWindowId(windowId)
  if (!normalizedWindowId) {
    return null
  }

  return hostStateStore.getWindowState(normalizedWindowId)
}

// 启动恢复时被跳过的路径：窗口级的一次性提示数据，随窗口生命周期存在。
// 不走快照也不走推送：窗口创建时就写进来，渲染层挂载后主动消费一次。
const startupSkippedPathListByWindowId = new Map()

/**
 * 读取并清空窗口的“启动跳过列表”。
 *
 * 语义是一次性消费：渲染层启动后主动拉一次，拿到就清掉，
 * 后续再拉（组件重挂载、页面刷新）都不会重复弹窗。
 */
function consumeStartupSkippedPathList(windowId) {
  const normalizedWindowId = normalizeWindowId(windowId)
  if (!normalizedWindowId) {
    return []
  }

  const pathList = startupSkippedPathListByWindowId.get(normalizedWindowId) || []
  startupSkippedPathListByWindowId.delete(normalizedWindowId)
  return [...pathList]
}

function setStartupSkippedPathList(windowId, pathList) {
  const normalizedWindowId = normalizeWindowId(windowId)
  if (!normalizedWindowId) {
    return
  }

  const normalizedPathList = Array.isArray(pathList)
    ? pathList.filter(item => typeof item === 'string' && item !== '')
    : []
  if (normalizedPathList.length === 0) {
    startupSkippedPathListByWindowId.delete(normalizedWindowId)
    return
  }

  startupSkippedPathListByWindowId.set(normalizedWindowId, normalizedPathList)
}

function updateHostWindowState(windowId, updater) {
  const normalizedWindowId = normalizeWindowId(windowId)
  if (!normalizedWindowId) {
    return null
  }

  return hostStateStore.updateWindowState(normalizedWindowId, updater)
}

function getRegisteredWindowIdList() {
  const registry = getOptionalWindowRegistry()
  if (!registry) {
    return []
  }

  return hostStateStore.getAllWindowStates()
    .map(windowState => normalizeWindowId(windowState.windowId))
    .filter(windowId => windowId && registry.getWindowById?.(windowId))
}

function findRegisteredWindowIdByWin(win) {
  if (!win) {
    return null
  }

  const registry = getOptionalWindowRegistry()
  if (!registry) {
    return null
  }

  const windowState = hostStateStore.findWindowStateByWin(win)
  if (windowState && registry.getWindowById?.(windowState.windowId) === win) {
    return normalizeWindowId(windowState.windowId)
  }

  return null
}

function findRegisteredWindowIdBySessionId(sessionId) {
  if (typeof sessionId !== 'string' || sessionId.trim() === '') {
    return null
  }

  return getRegisteredWindowIdList().find((windowId) => {
    return getRegistrySessionId(windowId) === sessionId
  }) || null
}

function getWindowById(windowId) {
  const normalizedWindowId = normalizeWindowId(windowId)
  if (!normalizedWindowId) {
    return null
  }

  return getOptionalWindowRegistry()?.getWindowById?.(normalizedWindowId) || null
}

function getWindowIdByWin(win) {
  return findRegisteredWindowIdByWin(win)
}

function getWindowIdByWebContentsId(webContentsId) {
  const win = (getOptionalWindowRegistry()?.getAllWindows?.() || []).find(item => item?.webContents?.id === webContentsId) || null
  return win ? findRegisteredWindowIdByWin(win) : null
}

function getParentWindowIdByWebContentsId(webContentsId) {
  if (!Number.isInteger(webContentsId)) {
    return null
  }

  const requestWebContents = webContents.fromId(webContentsId)
  if (!requestWebContents) {
    return null
  }

  const parentWindow = BrowserWindow.fromWebContents(requestWebContents)?.getParentWindow?.()
  return parentWindow ? getWindowIdByWin(parentWindow) : null
}

function listWindows() {
  return getOptionalWindowRegistry()?.getAllWindows?.() || []
}

function buildRuntimeHostDeps() {
  return {
    getWindowById: windowId => getWindowById(windowId),
    getDocumentContext: windowId => getDocumentContext(windowId),
    resolveOpenExistingTab: (targetPath, currentWindowId) => resolveOpenExistingTab(targetPath, currentWindowId),
    focusWindowById: windowId => focusWindow(windowId),
    buildRunnerEffectContext: ({ windowId, dispatchCommand }) => {
      if (!getWindowById(windowId)) {
        return {}
      }
      return buildEffectContextForWindow(windowId, {
        dispatchCommand,
      })
    },
    executeDocumentCommand: ({
      windowId,
      command,
      payload,
      runtime,
    }) => {
      if (!getWindowById(windowId)) {
        return null
      }

      const dispatch = createRuntimeDispatchAdapter(windowId, runtime)

      switch (command) {
        case 'document.save':
          return executeDocumentSaveCommandWithDispatcher(windowId, dispatch)

        case 'document.save-and-close':
          return dispatch(command, payload)

        case 'document.save-copy':
          return executeDocumentCopySaveCommandWithDispatcher(windowId, dispatch)

        case 'document.external.apply':
        case 'document.external.ignore':
          return executeExternalResolutionCommandWithDispatcher(
            windowId,
            command,
            payload || {},
            dispatch,
          ).then(result => result.commandResult)

        case 'document.edit':
          // 正文归属必须显式：没有 sessionId 的编辑命令会静默写错会话，
          // 这里直接拒绝，不留回退到“活动会话”的兼容分支。
          return updateTempContentWithDispatcher(
            windowId,
            payload?.content,
            dispatch,
            {
              sessionId: payload?.sessionId,
              seq: payload?.seq,
            },
          )

        case 'document.request-close':
          // BrowserWindow close 事件需要先拿到结构化 effects，再决定 preventDefault 与执行时机；
          // 因此这里不能像普通 UI 命令那样直接跑完整 effect 链。
          return dispatchCommandStateOnly(windowId, command, payload)

        case 'document.cancel-close':
          return dispatch(command, payload)

        case 'document.confirm-force-close':
          // 旧 force-close 宿主入口会先打 host flag 再触发原生 close；
          // 此时 close 事件仍需保留既有 preventDefault / finalize 语义，先只推进状态不落地 effect。
          if (isForceCloseRequested(windowId)) {
            return dispatchCommandStateOnly(windowId, command, payload)
          }
          return dispatch(command, payload)

        case 'document.reorder-tabs':
          // 标签顺序本身是持久化对象，重排后必须同步 tab-group.json，
          // 否则重启恢复会回到旧顺序。
          return dispatch(command, payload).then(async (result) => {
            await persistCurrentTabGroup(windowId)
            return result
          })

        default:
          return dispatch(command, payload)
      }
    },
    openDocumentWindow: async (targetPath, options = {}) => {
      return await createNew(targetPath, options.isRecent === true)
    },
    prepareOpenPathInCurrentWindow: async (windowId, targetPath, options = {}) => {
      return await prepareOpenPathInCurrentWindow(windowId, targetPath, options)
    },
    openDocumentInCurrentWindow: async (windowId, targetPath, options = {}) => {
      return await openDocumentInCurrentWindow(windowId, targetPath, options)
    },
    openDocumentTabInWindow: async (windowId, targetPath, options = {}) => {
      return await openDocumentTabInWindow(windowId, targetPath, options)
    },
    getTargetEditorWindowId: () => resolveTargetEditorWindowId(),
  }
}

export function getDocumentSessionRuntimeHostDeps() {
  getWindowRegistry()
  return buildRuntimeHostDeps()
}

function ensureSessionRuntimeInitialized() {
  return getDocumentSessionRuntime()
}

function deleteEditorWin(id) {
  const normalizedWindowId = normalizeWindowId(id)
  if (!normalizedWindowId) {
    return false
  }

  const registeredWin = getRegistryWindow(normalizedWindowId)
  const hostState = hostStateStore.getWindowState(normalizedWindowId)
  if (!registeredWin && !hostState) {
    return false
  }

  getWindowRegistry().unregisterWindow?.(normalizedWindowId)
  hostStateStore.unregisterWindowState(normalizedWindowId)
  startupSkippedPathListByWindowId.delete(normalizedWindowId)
  return true
}

function checkWinList() {
  if ((getOptionalWindowRegistry()?.getAllWindows?.() || []).length === 0) {
    app.exit()
  }
}

/**
 * 把“可能没传 sessionId”的调用收敛成具体会话 id。
 *
 * 多标签下外部监听必须按会话隔离，所以每个监听入口都需要明确自己服务于哪个会话；
 * 不传时一律回退到窗口当前活动会话，保持既有调用点语义不变。
 */
function resolveWatchSessionId(windowId, sessionId) {
  if (typeof sessionId === 'string' && sessionId.trim() !== '') {
    return sessionId.trim()
  }
  return getSessionByWindowId(windowId)?.sessionId || null
}

function getExternalWatchState(windowId, sessionId) {
  const resolvedSessionId = resolveWatchSessionId(windowId, sessionId)
  if (!resolvedSessionId) {
    return null
  }
  return getHostWindowState(windowId)?.externalWatchMap?.get(resolvedSessionId) || null
}

function ensureExternalWatchState(windowId, sessionId) {
  const normalizedWindowId = normalizeWindowId(windowId)
  const resolvedSessionId = resolveWatchSessionId(normalizedWindowId, sessionId)
  if (!normalizedWindowId || !resolvedSessionId) {
    return null
  }

  const windowState = getHostWindowState(normalizedWindowId)
  if (!windowState) {
    return null
  }

  if (!windowState.externalWatchMap) {
    windowState.externalWatchMap = new Map()
  }

  let watchState = windowState.externalWatchMap.get(resolvedSessionId)
  if (!watchState) {
    watchState = createExternalWatchState()
    windowState.externalWatchMap.set(resolvedSessionId, watchState)
  }

  return watchState
}

function isAllowImmediateClose(windowId) {
  return getHostWindowState(windowId)?.allowImmediateClose === true
}

function setAllowImmediateClose(windowId, allowImmediateClose) {
  updateHostWindowState(windowId, (windowState) => {
    windowState.allowImmediateClose = allowImmediateClose === true
  })
}

function isForceCloseRequested(windowId) {
  return getHostWindowState(windowId)?.forceClose === true
}

function setForceCloseRequested(windowId, forceClose) {
  updateHostWindowState(windowId, (windowState) => {
    windowState.forceClose = forceClose === true
  })
}

function getClosedManualRequestCompletions(windowId) {
  const completionList = getHostWindowState(windowId)?.lastClosedManualRequestCompletions
  return Array.isArray(completionList) ? [...completionList] : []
}

function setClosedManualRequestCompletions(windowId, completionList) {
  updateHostWindowState(windowId, (windowState) => {
    windowState.lastClosedManualRequestCompletions = Array.isArray(completionList)
      ? [...completionList]
      : []
  })
}

function isWindowAlive(win) {
  return Boolean(win) && (typeof win.isDestroyed !== 'function' || win.isDestroyed() === false)
}

function createExternalWatchState() {
  return fileWatchUtil.createWatchState()
}

function getExternalWatchBridge(windowId, sessionId) {
  const normalizedWindowId = normalizeWindowId(windowId)
  if (!normalizedWindowId) {
    return null
  }

  const windowState = getHostWindowState(normalizedWindowId)
  if (!windowState) {
    return null
  }

  const resolvedSessionId = resolveWatchSessionId(normalizedWindowId, sessionId)
  if (!resolvedSessionId) {
    return null
  }

  if (!windowState.externalWatchBridgeMap) {
    windowState.externalWatchBridgeMap = new Map()
  }

  const cachedBridge = windowState.externalWatchBridgeMap.get(resolvedSessionId)
  if (cachedBridge) {
    return cachedBridge
  }

  const externalWatchState = ensureExternalWatchState(normalizedWindowId, resolvedSessionId)
  if (!externalWatchState) {
    return null
  }

  const externalWatchBridge = createExternalWatchBridge({
    watch,
    watchState: externalWatchState,
    dispatchCommand: (command, payload, options = {}) => {
      // 监听事件必须定向回它自己的会话：
      // 后台标签的外部变更不能打到窗口当前活动标签上。
      return dispatchCommand(normalizedWindowId, command, payload, {
        ...options,
        sessionId: options.sessionId || resolvedSessionId,
      })
    },
    getCurrentBindingToken: () => getCurrentWatchBindingToken(normalizedWindowId, resolvedSessionId),
    getCurrentObservedFloor: () => getCurrentWatchObservedFloor(normalizedWindowId, resolvedSessionId),
  })
  windowState.externalWatchBridgeMap.set(resolvedSessionId, externalWatchBridge)
  return externalWatchBridge
}

function peekExternalWatchBridge(windowId, sessionId) {
  const normalizedWindowId = normalizeWindowId(windowId)
  const resolvedSessionId = resolveWatchSessionId(normalizedWindowId, sessionId)
  if (!normalizedWindowId || !resolvedSessionId) {
    return null
  }
  return getHostWindowState(normalizedWindowId)?.externalWatchBridgeMap?.get(resolvedSessionId) || null
}

function getSessionByWindowId(windowId) {
  const normalizedWindowId = normalizeWindowId(windowId)
  if (!normalizedWindowId) {
    return null
  }

  const { store } = ensureSessionRuntimeInitialized()
  const sessionId = getRegistrySessionId(normalizedWindowId)
  return (sessionId ? store.getSession(sessionId) : null)
    || store.getSessionByWindowId(normalizedWindowId)
}

function publishSnapshotChanged(windowId, snapshot) {
  const normalizedWindowId = normalizeWindowId(windowId)
  if (!normalizedWindowId) {
    return null
  }
  const { windowBridge } = ensureSessionRuntimeInitialized()
  return windowBridge.publishSnapshotChanged({
    windowId: normalizedWindowId,
    snapshot,
  })
}

function publishWindowMessage(windowId, data) {
  const normalizedWindowId = normalizeWindowId(windowId)
  if (!normalizedWindowId || !data) {
    return null
  }
  const { windowBridge } = ensureSessionRuntimeInitialized()
  return windowBridge.publishMessage({
    windowId: normalizedWindowId,
    data,
  })
}

function publishFullScreenChanged(win, isFullScreen) {
  if (!isWindowAlive(win)) {
    return null
  }

  return sendUtil.send(win, {
    event: 'full-screen-changed',
    data: isFullScreen === true,
  })
}

function publishWindowSizeChanged(win, isMaximize) {
  if (!isWindowAlive(win)) {
    return null
  }

  return sendUtil.send(win, {
    event: 'window-size',
    data: {
      isMaximize: isMaximize === true,
    },
  })
}

function publishAlwaysOnTopChanged(win, isAlwaysOnTop) {
  if (!isWindowAlive(win)) {
    return null
  }

  return sendUtil.send(win, {
    event: 'always-on-top-changed',
    data: isAlwaysOnTop === true,
  })
}

/**
 * renderer 重载后会丢失本地 store，需要由宿主重新回灌当前窗口状态。
 */
function publishHostWindowState(win) {
  if (!isWindowAlive(win)) {
    return null
  }

  publishFullScreenChanged(win, win.isFullScreen?.() === true)
  publishWindowSizeChanged(win, win.isMaximized?.() === true)
  publishAlwaysOnTopChanged(win, win.isAlwaysOnTop?.() === true)
  return true
}

function publishHostWindowStateByWindowId(windowId) {
  const normalizedWindowId = normalizeWindowId(windowId)
  if (!normalizedWindowId) {
    return null
  }

  return publishHostWindowState(getWindowById(normalizedWindowId))
}

function getSnapshotSignature(snapshot) {
  return JSON.stringify(snapshot || null)
}

function syncWindowStateFromSession(windowId, session) {
  const normalizedWindowId = normalizeWindowId(windowId)
  if (!normalizedWindowId || !session) {
    return
  }

  updateHostWindowState(normalizedWindowId, (windowState) => {
    windowState.forceClose = session.closeRuntime.forceClose === true
  })
}

function createInitialSession({
  sessionId,
  filePath,
  exists,
  content,
  isRecent,
}) {
  if (exists) {
    return createBoundFileSession({
      sessionId,
      path: filePath,
      content,
      stat: null,
    })
  }

  if (filePath && isRecent) {
    return createRecentMissingSession({
      sessionId,
      missingPath: filePath,
    })
  }

  const draftSession = createDraftSession({
    sessionId,
  })

  if (filePath) {
    draftSession.documentSource.missingPath = filePath
    draftSession.documentSource.missingReason = MISSING_PATH_REASON.OPEN_TARGET_MISSING
  }

  return draftSession
}

function registerSessionForWindow(windowId, session, groupId = null) {
  const normalizedWindowId = normalizeWindowId(windowId)
  if (!normalizedWindowId) {
    return
  }
  const { store } = ensureSessionRuntimeInitialized()
  store.createSession(session)
  bindSessionForWindow(normalizedWindowId, session, groupId)
}

function bindSessionForWindow(windowId, session, groupId = null) {
  const normalizedWindowId = normalizeWindowId(windowId)
  if (!normalizedWindowId || !session?.sessionId) {
    return
  }

  const { store } = ensureSessionRuntimeInitialized()
  store.bindWindowToSession({
    windowId: normalizedWindowId,
    sessionId: session.sessionId,
    // 指定栏：新会话直接挂到这一栏，并在 store 里把它设为该栏的激活标签。
    // 不传就沿用「聚焦栏」的老行为。
    groupId: typeof groupId === 'string' && groupId !== '' ? groupId : null,
  })
  getWindowRegistry().bindSession?.({
    windowId: normalizedWindowId,
    sessionId: session.sessionId,
  })
  syncWindowStateFromSession(normalizedWindowId, session)
  publishSnapshotChanged(normalizedWindowId)
}

function getDirectoryWatchService() {
  return ensureSessionRuntimeInitialized().directoryWatchService || null
}

async function stopDirectoryWatch(windowId) {
  const normalizedWindowId = normalizeWindowId(windowId)
  if (!normalizedWindowId) {
    return true
  }

  const directoryWatchService = getDirectoryWatchService()
  if (typeof directoryWatchService?.clearWindowDirectory === 'function') {
    return await directoryWatchService.clearWindowDirectory(normalizedWindowId)
  }
  if (typeof directoryWatchService?.stopWindowDirectory === 'function') {
    return await directoryWatchService.stopWindowDirectory(normalizedWindowId)
  }
  return true
}

function normalizeDirectoryWatchRebindResult(result) {
  if (!result) {
    return result
  }

  if (result.ok === true || result.ok === false) {
    return result
  }

  return {
    ok: true,
    directoryState: result,
    directoryPath: result.directoryPath || null,
    activePath: result.activePath || null,
  }
}

function isDirectoryWatchRebindMatched(result) {
  const directoryState = result?.directoryState || null
  if (!directoryState) {
    return true
  }

  return (result?.directoryPath || null) === (directoryState.directoryPath || null)
    && (result?.activePath || null) === (directoryState.activePath || null)
}

function createDirectoryWatchRebindFailureResult({
  directoryState = null,
  bindingResult = null,
  error = null,
} = {}) {
  return {
    ok: false,
    reason: 'directory-watch-rebind-failed',
    directoryState,
    directoryPath: bindingResult?.directoryPath || null,
    activePath: bindingResult?.activePath || null,
    error: bindingResult?.error || error || null,
  }
}

async function applyDirectoryWatchRebind(windowId, session) {
  const normalizedWindowId = normalizeWindowId(windowId)
  if (!normalizedWindowId || !session) {
    return null
  }

  const runtime = ensureSessionRuntimeInitialized()
  const directoryWatchService = runtime.directoryWatchService || null
  if (!directoryWatchService) {
    return null
  }

  let rebindResult = null
  if (typeof directoryWatchService.rebindWindowDirectoryFromSession === 'function') {
    rebindResult = normalizeDirectoryWatchRebindResult(
      await directoryWatchService.rebindWindowDirectoryFromSession(normalizedWindowId, session),
    )
  } else if (typeof runtime.fileManagerService?.resolveDirectoryStateFromSession === 'function') {
    const directoryState = await runtime.fileManagerService.resolveDirectoryStateFromSession(session)
    if (!directoryState?.directoryPath) {
      await stopDirectoryWatch(normalizedWindowId)
      rebindResult = {
        ok: true,
        directoryState,
        directoryPath: null,
        activePath: null,
      }
    } else {
      const bindingResult = await directoryWatchService.rebindWindowDirectory?.(normalizedWindowId, directoryState.directoryPath, {
        activePath: directoryState.activePath,
      })
      rebindResult = (bindingResult?.ok === true && isDirectoryWatchRebindMatched({
        ...bindingResult,
        directoryState,
      }))
        ? {
            ok: true,
            directoryState,
            directoryPath: bindingResult.directoryPath || null,
            activePath: bindingResult.activePath || null,
          }
        : createDirectoryWatchRebindFailureResult({
            directoryState,
            bindingResult,
          })
    }
  }

  if (!rebindResult) {
    return null
  }

  if (rebindResult.ok !== true || !isDirectoryWatchRebindMatched(rebindResult)) {
    return createDirectoryWatchRebindFailureResult({
      directoryState: rebindResult.directoryState || null,
      bindingResult: rebindResult,
      error: rebindResult.error || null,
    })
  }

  if (rebindResult.directoryState) {
    runtime.windowBridge.publishFileManagerDirectoryChanged?.({
      windowId: normalizedWindowId,
      directoryState: rebindResult.directoryState,
    })
  }

  return rebindResult
}

/**
 * 目录监听重绑的代次封印（每个窗口一个代次号）。
 *
 * 命令的 dispatch 是同步的，所以状态推进不会乱；但重绑是异步 I/O，
 * 两条改变活动会话的命令重叠时，先发起、后落地的那次会把监听写回旧会话，
 * 造成「标签已经是 C，侧边栏目录与外部变更监听却还是 B」。
 */
const directoryWatchRebindGuard = createRebindGuard()

function getActiveSessionByWindowId(windowId) {
  const { store } = ensureSessionRuntimeInitialized()
  return store.getSessionByWindowId?.(windowId) || null
}

/**
 * 把窗口的目录监听绑到会话上，并对重叠落地做代次封印。
 *
 * 第 2 个参数不传时按当前活动会话处理；所有调用点都传了各自意图的会话，
 * 封印只在“落地期间又有新请求”时才介入：丢弃本次结果，
 * 按当前活动会话重放一次，保证最后落地的是最新意图。
 */
async function rebindDirectoryWatchForSession(windowId, session = null) {
  const normalizedWindowId = normalizeWindowId(windowId)
  if (!normalizedWindowId) {
    return null
  }

  return await directoryWatchRebindGuard.run({
    windowId: normalizedWindowId,
    target: session || getActiveSessionByWindowId(normalizedWindowId),
    task: targetSession => applyDirectoryWatchRebind(normalizedWindowId, targetSession),
    resolveLatest: id => getActiveSessionByWindowId(id),
    isAlive: id => isWindowAlive(getWindowById(id)),
  })
}

function stopExternalWatch(windowId, sessionId = null) {
  const normalizedWindowId = normalizeWindowId(windowId)
  if (!normalizedWindowId) {
    return true
  }

  if (sessionId) {
    return peekExternalWatchBridge(normalizedWindowId, sessionId)?.stop?.() ?? true
  }

  // 不指定会话时停掉该窗口的全部监听（关窗、回滚等场景）。
  const bridgeMap = getHostWindowState(normalizedWindowId)?.externalWatchBridgeMap
  if (!bridgeMap) {
    return true
  }

  let stopped = true
  for (const bridge of bridgeMap.values()) {
    try {
      stopped = (bridge?.stop?.() ?? true) && stopped
    }
    catch {
      stopped = false
    }
  }
  return stopped
}

function getCurrentWatchBindingToken(windowId, sessionId) {
  const resolvedSessionId = resolveWatchSessionId(windowId, sessionId)
  const session = resolvedSessionId
    ? ensureSessionRuntimeInitialized().store.getSession(resolvedSessionId)
    : null
  return Number.isFinite(session?.watchRuntime?.bindingToken)
    ? session.watchRuntime.bindingToken
    : null
}

function getCurrentWatchObservedFloor(windowId, sessionId) {
  const resolvedSessionId = resolveWatchSessionId(windowId, sessionId)
  const session = resolvedSessionId
    ? ensureSessionRuntimeInitialized().store.getSession(resolvedSessionId)
    : null
  return Number.isFinite(session?.watchRuntime?.eventFloorObservedAt)
    ? session.watchRuntime.eventFloorObservedAt
    : 0
}

/**
 * 启动某个会话的外部文件监听。
 *
 * 第二个参数既可以是会话 id，也可以是 options：
 * 单会话时代的 `startExternalWatch(windowId, options)` 调用点保持原语义，
 * 多标签新增的调用点直接传会话 id。
 */
function startExternalWatch(windowId, sessionIdOrOptions = null, options = {}) {
  const normalizedWindowId = normalizeWindowId(windowId)
  const isSessionIdArgument = typeof sessionIdOrOptions === 'string' && sessionIdOrOptions.trim() !== ''
  const resolvedSessionId = isSessionIdArgument
    ? sessionIdOrOptions.trim()
    : resolveWatchSessionId(normalizedWindowId, null)
  const startOptions = isSessionIdArgument
    ? options
    : (sessionIdOrOptions || {})

  const session = resolvedSessionId
    ? ensureSessionRuntimeInitialized().store.getSession(resolvedSessionId)
    : null
  const requestedPath = typeof startOptions?.watchingPath === 'string' && startOptions.watchingPath.trim() !== ''
    ? startOptions.watchingPath
    : session?.watchRuntime?.watchingPath || session?.documentSource?.path || null
  return getExternalWatchBridge(normalizedWindowId, resolvedSessionId)?.start?.({
    ...startOptions,
    watchingPath: requestedPath,
  }) || {
    ok: false,
    watchingPath: null,
    watchingDirectoryPath: null,
    error: new Error('watch bridge missing'),
  }
}

function finalizeWindowClose(windowId) {
  const normalizedWindowId = normalizeWindowId(windowId)
  if (!normalizedWindowId) {
    return
  }

  // 关窗时把该窗口的标签组写盘：
  // 重启恢复的应该是“最后关闭的窗口”，而不是“最后一次操作标签的窗口”。
  // 必须在销毁会话 / 注销窗口之前，否则拿不到完整标签列表；
  // 必须同步写，checkWinList() 可能立刻 app.exit()，异步写盘会被截断。
  persistCurrentTabGroupSync(normalizedWindowId)
  // 窗口没了，代次号也要清，别让 Map 随开关窗口增长。
  directoryWatchRebindGuard.clear(normalizedWindowId)

  const closingSession = getSessionByWindowId(normalizedWindowId)
  setClosedManualRequestCompletions(
    normalizedWindowId,
    Array.isArray(closingSession?.saveRuntime?.completedManualRequests)
      ? closingSession.saveRuntime.completedManualRequests
      : [],
  )
  void stopDirectoryWatch(normalizedWindowId)
  stopExternalWatch(normalizedWindowId)

  // 关窗要销毁该窗口的**全部**会话，不能只销毁活动会话。
  //
  // 多标签下 `getSessionByWindowId` 只返回活动会话，其余标签会残留在
  // `sessionMap` / `sessionWindowMap` 里。之后打开同一个文件时，
  // `findOpenDocumentTab` 会命中残留会话并把打开请求当成“已打开”，
  // 尝试聚焦一个已经不存在的窗口：用户看到的是“打开文件没任何反应”，
  // 而且假聚焦会顺手把已关闭窗口的标签组写回 tab-group.json。
  //
  // 先拷贝列表再逐个销毁：`destroySession` 会改写窗口的 sessionIds。
  const { store } = ensureSessionRuntimeInitialized()
  const windowSessionIds = [...(store.getSessionIdsByWindowId?.(normalizedWindowId) || [])]
  for (const sessionId of windowSessionIds) {
    store.destroySession(sessionId)
  }

  deleteEditorWin(normalizedWindowId)
  checkWinList()
}

async function refreshRecentOrderBeforeClose(windowId) {
  const documentPath = getSessionByWindowId(windowId)?.documentSource?.path || null
  if (!documentPath) {
    return false
  }

  try {
    await recent.add(documentPath)
    return true
  } catch {
    // recent 只是关闭链路的附属持久化，失败时不能阻塞真实关窗。
    return false
  }
}

async function refreshRecentOrderAfterOpen(documentPath) {
  if (!documentPath) {
    return false
  }

  try {
    await recent.add(documentPath)
    return true
  } catch {
    // recent 只是打开成功后的附属持久化，失败时不能回滚真实开窗。
    return false
  }
}

/**
 * 把窗口当前标签组整理成待持久化结构。
 *
 * 只记有磁盘路径的标签：草稿没有路径，重启后无法恢复成“同一个文档”，
 * 强行记一个空路径只会让恢复逻辑多一个分支。
 *
 * 多栏并排后，payload 按栏组织：
 * - 单栏仍返回旧的 `{ tabs, activeIndex }`，存档文件与旧版本完全一致
 * - 多栏返回 `{ version:2, groups:[{tabs,activeIndex}], focusedGroupIndex }`
 *   （空栏不落盘：重启后没有文档的栏没有恢复价值）
 */
function buildTabGroupPayload(windowId) {
  const { store } = ensureSessionRuntimeInitialized()
  const activeSessionId = store.getActiveSessionIdByWindowId?.(windowId) || null

  const groupIds = typeof store.getGroupIdsByWindowId === 'function'
    ? store.getGroupIdsByWindowId(windowId) || []
    : []
  const focusedGroupId = typeof store.getFocusedGroupIdByWindowId === 'function'
    ? store.getFocusedGroupIdByWindowId(windowId)
    : null

  const buildGroupPayload = (targetGroupId) => {
    const groupSessionIds = targetGroupId
      ? store.getSessionIdsByGroupId?.({ windowId, groupId: targetGroupId }) || []
      : store.getSessionIdsByWindowId?.(windowId) || []
    const tabPathList = []
    let activeIndex = 0
    let activeSessionInGroup = false
    for (const sessionId of groupSessionIds) {
      const session = store.getSession(sessionId)
      const documentPath = session?.documentSource?.path || null
      if (!documentPath) {
        continue
      }
      if (sessionId === activeSessionId) {
        activeIndex = tabPathList.length
        activeSessionInGroup = true
      }
      tabPathList.push(documentPath)
    }
    return {
      tabs: tabPathList,
      activeIndex,
      activeInGroup: activeSessionInGroup,
    }
  }

  // 单栏（含“store 还是旧形态”的兜底）：保持旧 payload。
  if (groupIds.length <= 1) {
    const single = buildGroupPayload(groupIds[0] || null)
    return {
      tabs: single.tabs,
      activeIndex: single.activeIndex,
    }
  }

  const groupList = []
  let focusedGroupIndex = 0
  let focusedIndexMatched = false
  let activeGroupIndex = 0
  let activeIndexMatched = false
  for (const groupId of groupIds) {
    const groupPayload = buildGroupPayload(groupId)
    if (groupPayload.tabs.length === 0) {
      continue
    }
    const targetIndex = groupList.length
    if (groupPayload.activeInGroup) {
      activeGroupIndex = targetIndex
      activeIndexMatched = true
    }
    if (groupId === focusedGroupId && !focusedIndexMatched) {
      focusedGroupIndex = targetIndex
      focusedIndexMatched = true
    }
    groupList.push({
      tabs: groupPayload.tabs,
      activeIndex: groupPayload.activeIndex,
    })
  }

  // 分出来的栏全部是空栏：没有可恢复的内容，退回旧形态。
  if (groupList.length <= 1) {
    const single = groupList[0] || { tabs: [], activeIndex: 0 }
    return {
      tabs: single.tabs,
      activeIndex: single.activeIndex,
    }
  }

  // 焦点栏是空栏（不落盘）时，把焦点交给“窗口级活动会话所在的那一栏”，
  // 这样重启后的焦点栏与关窗前的编辑位置一致。
  if (!focusedIndexMatched && activeIndexMatched) {
    focusedGroupIndex = activeGroupIndex
  }

  return {
    version: 2,
    groups: groupList,
    focusedGroupIndex,
  }
}

/**
 * 把窗口当前的标签组写盘。
 */
async function persistCurrentTabGroup(windowId) {
  const normalizedWindowId = normalizeWindowId(windowId)
  if (!normalizedWindowId) {
    return null
  }

  return await tabGroup.save(buildTabGroupPayload(normalizedWindowId))
}

/**
 * 关窗链路的同步版本。
 *
 * 最后一个窗口关闭时 `checkWinList()` 会立刻 `app.exit()`，
 * 异步写盘会被进程退出截断，所以关窗必须同步落盘。
 */
function persistCurrentTabGroupSync(windowId) {
  const normalizedWindowId = normalizeWindowId(windowId)
  if (!normalizedWindowId) {
    return null
  }

  return tabGroup.saveSync(buildTabGroupPayload(normalizedWindowId))
}

/**
 * 启动时按上次的标签组恢复窗口。
 *
 * 统一排除策略：缺失路径跳过并提示，读取失败路径只记日志、不提示。
 * 第一个路径不再特殊保留成 recent-missing 标签；第一个“真的能打开”的路径负责开窗，
 * 其余按原始顺序挂成标签。
 *
 * 跳过列表必须在**开窗之前**确定：它随窗口创建写进窗口状态，
 * 渲染层挂载后主动消费一次就能拿到，不依赖任何推送。
 * 因此这里先扫描 `pathExists`，再建窗口；读取失败的路径在恢复过程中才暴露，
 * 属于权限/占用类极低概率场景，只记日志、不进跳过提示。
 *
 * 恢复完后按 `activeIndex` 把活动标签落回上次的位置：
 * 它记的是「有路径标签列表」里的下标，而缺失文件会被跳过，
 * 所以必须按「原始下标 → 实际恢复的 sessionId」映射，不能直接当数组下标用。
 *
 * 返回值统一为结构化结果：
 * - 成功：`{ ok: true, windowId, requestedTabCount, restoredTabCount, activeSessionId, skippedPathList }`
 * - 失败：透传 `createNew` 的结构化失败结果，或兜底 `{ ok: false, reason: 'window-create-failed' }`
 *
 * 不返回裸 windowId：`createNew` 自身在失败时返回的是结构化对象，
 * 混合类型会让调用方把失败结果当成窗口 id 继续传下去。
 */
async function restoreTabGroup(pathList, activeIndex = 0) {
  const candidatePathList = Array.isArray(pathList)
    ? pathList.filter(item => typeof item === 'string' && item.trim() !== '')
    : []

  // 第一轮只做存在性扫描：跳过列表必须在建窗口前完整确定。
  // 保留原始下标，activeIndex 映射仍然按上次的标签顺序算。
  const existingEntryList = []
  const skippedPathList = []
  for (let i = 0; i < candidatePathList.length; i++) {
    const targetPath = candidatePathList[i]
    if (await fs.pathExists(targetPath)) {
      existingEntryList.push({ index: i, path: targetPath })
    }
    else {
      skippedPathList.push(targetPath)
    }
  }

  // 第二个循环才建窗口：第一个能读出来的路径负责开窗，
  // 跳过列表随窗口创建一并写入窗口状态。
  let windowId = null
  let openedEntry = null
  let openedPosition = -1
  for (let i = 0; i < existingEntryList.length; i++) {
    const entry = existingEntryList[i]
    // 恢复路径只接受能读出来的文件：isRecent 固定为 false，
    // 缺失路径已在扫描阶段排除，这里不会再产生 recent-missing 会话。
    const createResult = await createNew(entry.path, false, {
      startupSkippedPathList: skippedPathList,
    })
    const createdWindowId = typeof createResult === 'string' && createResult !== '' ? createResult : null
    if (!createdWindowId) {
      // 只有“目标文件读失败”可以降级为跳过；
      // 窗口壳创建失败属于应用级故障，继续试下一个路径没有意义，直接透传。
      if (createResult?.reason === 'open-target-read-failed') {
        console.warn('[startup] 标签文件读取失败，已跳过:', entry.path)
        continue
      }
      return createResult?.ok === false
        ? createResult
        : { ok: false, reason: 'window-create-failed', path: entry.path }
    }

    windowId = createdWindowId
    openedEntry = entry
    openedPosition = i
    break
  }

  // 一个都没能恢复：开空草稿窗口，跳过列表照样带进窗口状态。
  // 这里刻意不写 tab-group.json，让原标签组留到下次启动再试一次，
  // 避免一次误判就把用户的标签组清空。
  if (!windowId) {
    const createResult = await createNew(null, false, {
      startupSkippedPathList: skippedPathList,
    })
    const emptyWindowId = typeof createResult === 'string' && createResult !== '' ? createResult : null
    if (!emptyWindowId) {
      return createResult?.ok === false
        ? createResult
        : { ok: false, reason: 'window-create-failed', path: null }
    }

    return {
      ok: true,
      windowId: emptyWindowId,
      requestedTabCount: candidatePathList.length,
      restoredTabCount: 0,
      activeSessionId: null,
      skippedPathList,
    }
  }

  const restoredIndexList = []
  const restoredSessionIdList = []

  const firstSession = getSessionByWindowId(windowId)
  if (firstSession?.sessionId) {
    restoredIndexList.push(openedEntry.index)
    restoredSessionIdList.push(firstSession.sessionId)
  }

  // openedPosition 之前的路径已经全部扫过，这里从它之后按原始顺序继续挂标签，
  // 标签顺序与上次保持一致。
  for (let i = openedPosition + 1; i < existingEntryList.length; i++) {
    const entry = existingEntryList[i]
    try {
      const content = await fs.readFile(entry.path, 'utf-8')
      const switchResult = await switchSessionInCurrentWindow(windowId, {
        documentPath: entry.path,
        content,
        trigger: 'startup',
      })
      const restoredSessionId = switchResult?.snapshot?.sessionId || null
      if (switchResult?.ok === true && restoredSessionId) {
        restoredIndexList.push(entry.index)
        restoredSessionIdList.push(restoredSessionId)
      }
      else {
        console.warn('[startup] 标签恢复失败，已跳过:', entry.path)
      }
    }
    catch {
      // 单个标签恢复失败不能影响其他标签。
      console.warn('[startup] 标签文件读取失败，已跳过:', entry.path)
    }
  }

  const normalizedActiveIndex = Number.isInteger(activeIndex) && activeIndex >= 0
    ? activeIndex
    : 0
  const targetPosition = restoredIndexList.indexOf(normalizedActiveIndex)
  const targetSessionId = targetPosition >= 0
    ? restoredSessionIdList[targetPosition]
    // 目标标签缺失时回退到最后一个成功恢复的标签（与旧行为一致）
    : restoredSessionIdList[restoredSessionIdList.length - 1]

  const { store } = ensureSessionRuntimeInitialized()
  if (targetSessionId && store.getActiveSessionIdByWindowId?.(windowId) !== targetSessionId) {
    await activateTabInWindow(windowId, targetSessionId)
  }

  return {
    ok: true,
    windowId,
    requestedTabCount: candidatePathList.length,
    restoredTabCount: restoredSessionIdList.length,
    activeSessionId: targetSessionId || null,
    skippedPathList,
  }
}

/**
 * 多栏恢复：按栏把上次的标签铺回窗口。
 *
 * 单栏存档在这里等价于旧行为（groups 只有一个），走的是同一条 restoreTabGroup，
 * 所以“没有分栏的用户”看到的行为与改造前完全一致。
 *
 * 逐栏恢复的关键顺序：
 * 1. 第一栏交给 restoreTabGroup 负责建窗口（它已经处理“文件缺失跳过/读取失败降级”）
 * 2. 其余栏先建组并聚焦，再用 switchSessionInCurrentWindow 把文档挂进该栏——
 *    新建标签一律挂到焦点栏，这是渲染层与主进程共同遵守的单一规则
 * 3. 每栏按 activeIndex 把活动标签落回去
 * 4. 最后把焦点还给存档里的焦点栏
 */
async function restoreTabGroups(savedTabGroup) {
  const normalized = normalizeSavedTabGroups(savedTabGroup)
  const groupList = normalized.groups
  const firstGroup = groupList[0] || { tabs: [], activeIndex: 0 }

  const result = await restoreTabGroup(firstGroup.tabs, firstGroup.activeIndex)
  if (!result?.ok || !result.windowId) {
    return result
  }

  const windowId = result.windowId
  const { store } = ensureSessionRuntimeInitialized()
  const restoredGroupIdList = []
  let requestedTabCount = firstGroup.tabs.length
  let restoredTabCount = result.restoredTabCount || 0

  const firstGroupId = typeof store.getFocusedGroupIdByWindowId === 'function'
    ? store.getFocusedGroupIdByWindowId(windowId)
    : null
  if (firstGroupId) {
    restoredGroupIdList.push(firstGroupId)
  }

  for (let groupIndex = 1; groupIndex < groupList.length; groupIndex++) {
    const group = groupList[groupIndex]
    requestedTabCount += group.tabs.length

    const groupId = `group-${groupIndex + 1}`
    const created = await createGroupInWindow(windowId, groupId)
    if (!created) {
      console.warn('[startup] 标签组恢复失败，已跳过:', groupId)
      continue
    }
    restoredGroupIdList.push(groupId)

    const restoredSessionIds = []
    for (const documentPath of group.tabs) {
      try {
        const content = await fs.readFile(documentPath, 'utf-8')
        const switchResult = await switchSessionInCurrentWindow(windowId, {
          documentPath,
          content,
          trigger: 'startup',
        })
        const restoredSessionId = switchResult?.snapshot?.sessionId || null
        if (switchResult?.ok === true && restoredSessionId) {
          restoredSessionIds.push(restoredSessionId)
          restoredTabCount += 1
        }
        else {
          console.warn('[startup] 标签恢复失败，已跳过:', documentPath)
        }
      }
      catch {
        // 单个标签恢复失败不能影响其他栏。
        console.warn('[startup] 标签文件读取失败，已跳过:', documentPath)
      }
    }

    const targetSessionId = restoredSessionIds[Math.min(group.activeIndex, restoredSessionIds.length - 1)]
    if (targetSessionId) {
      await activateTabInWindow(windowId, targetSessionId)
    }
  }

  // 焦点栏：存档里的下标映射回真实存在的组，越界就留在最后一个恢复成功的栏。
  const focusedIndex = Math.min(
    Math.max(normalized.focusedGroupIndex, 0),
    Math.max(restoredGroupIdList.length - 1, 0),
  )
  const focusedGroupId = restoredGroupIdList[focusedIndex]
  if (focusedGroupId) {
    await activateGroupInWindow(windowId, focusedGroupId)
  }

  return {
    ...result,
    requestedTabCount,
    restoredTabCount,
    groupCount: restoredGroupIdList.length,
  }
}

/**
 * 把存档（旧形态或 v2）归一成“每个标签组一组路径”。
 *
 * 与 tabGroup 数据层的归一规则保持一致：
 * 只做结构收敛，不做路径去重（去重发生在读写存档时）。
 */
function normalizeSavedTabGroups(savedTabGroup) {
  if (Array.isArray(savedTabGroup)) {
    return {
      groups: [{ tabs: savedTabGroup, activeIndex: 0 }],
      focusedGroupIndex: 0,
    }
  }

  const rawGroupList = Array.isArray(savedTabGroup?.groups)
    ? savedTabGroup.groups
    : [{ tabs: savedTabGroup?.tabs, activeIndex: savedTabGroup?.activeIndex }]

  const groupList = rawGroupList
    .map((group) => {
      const tabList = (Array.isArray(group?.tabs) ? group.tabs : [])
        .filter(item => typeof item === 'string' && item.trim() !== '')
        .map(item => item.trim())
      const rawActiveIndex = Number.isInteger(group?.activeIndex) ? group.activeIndex : 0
      const activeIndex = tabList.length === 0
        ? 0
        : Math.min(Math.max(rawActiveIndex, 0), tabList.length - 1)
      return { tabs: tabList, activeIndex }
    })
    .filter(group => group.tabs.length > 0)

  if (groupList.length === 0) {
    return {
      groups: [{ tabs: [], activeIndex: 0 }],
      focusedGroupIndex: 0,
    }
  }

  const rawFocusedIndex = Number.isInteger(savedTabGroup?.focusedGroupIndex)
    ? savedTabGroup.focusedGroupIndex
    : 0

  return {
    groups: groupList,
    focusedGroupIndex: Math.min(Math.max(rawFocusedIndex, 0), groupList.length - 1),
  }
}

function createOpenTargetReadFailedResult(documentPath) {
  return {
    ok: false,
    reason: 'open-target-read-failed',
    path: documentPath || null,
  }
}

function createWindowShellLoadFailedResult(documentPath) {
  return {
    ok: false,
    reason: 'window-shell-load-failed',
    path: documentPath || null,
  }
}

function isDevRendererMode() {
  return isDevServerMode()
}

function getWindowShellLoadFailureContent(documentPath) {
  const language = resolveLanguagePreference(configUtil.getConfig().language, app?.getLocale?.())
  const isDevMode = isDevRendererMode()

  if (language === 'en-US') {
    return {
      title: 'Failed to load editor window',
      body: documentPath
        ? `${isDevMode
          ? 'Unable to load the editor window. Please make sure the local dev server is running.'
          : 'Unable to load the editor window. Please verify the application files are complete.'}\nTarget file: ${documentPath}`
        : (isDevMode
            ? 'Unable to load the editor window. Please make sure the local dev server is running.'
            : 'Unable to load the editor window. Please verify the application files are complete.'),
    }
  }

  return {
    title: '编辑器界面加载失败',
    body: documentPath
      ? `${isDevMode
        ? '无法加载编辑器界面，请检查本地开发服务器是否已启动。'
        : '无法加载编辑器界面，请检查应用安装文件是否完整。'}\n目标文件：${documentPath}`
      : (isDevMode
          ? '无法加载编辑器界面，请检查本地开发服务器是否已启动。'
          : '无法加载编辑器界面，请检查应用安装文件是否完整。'),
  }
}

function showWindowShellLoadFailureDialog(documentPath) {
  const content = getWindowShellLoadFailureContent(documentPath)
  try {
    dialog.showErrorBox(content.title, content.body)
  } catch {
    // 原生错误框失败时不能再继续抛错，避免把真正的加载失败原因掩盖掉。
  }
}

async function loadWindowShellContent(win) {
  // 主进程不再按配置选择启动路由，一律打开编辑页，由渲染层按 startView 决定三态视图
  const hash = 'editor'

  if (isDevRendererMode()) {
    await win.loadURL(`http://localhost:8080/#/${hash}`)
    win.webContents.openDevTools({ mode: 'undocked' })
    return
  }

  await win.loadFile(path.resolve(__dirname, '../../../web-dist/index.html'), { hash })
}

function createObservedAtSequence(windowId) {
  let nextObservedAt = (getCurrentWatchObservedFloor(windowId) || 0) + 1

  return () => {
    const observedAt = nextObservedAt
    nextObservedAt += 1
    return observedAt
  }
}

function isSessionAlreadyMissing(session) {
  if (!session) {
    return false
  }

  return session.documentSource?.exists === false
    && session.diskSnapshot?.exists === false
}

async function reconcileOpenedDocumentAgainstDisk(windowId, documentPath) {
  const normalizedWindowId = normalizeWindowId(windowId)
  if (!normalizedWindowId || !documentPath) {
    return false
  }

  const bindingToken = getCurrentWatchBindingToken(normalizedWindowId)
  if (!Number.isFinite(bindingToken)) {
    return false
  }

  const nextObservedAt = createObservedAtSequence(normalizedWindowId)
  const watchingPath = documentPath
  const dispatchWatchCommand = async (command, payload = {}, options = {}) => {
    return await dispatchCommand(normalizedWindowId, command, {
      bindingToken,
      watchingPath,
      ...payload,
    }, {
      publishSnapshotChanged: 'if-changed',
      ...options,
    })
  }

  const dispatchMissingIfNeeded = async (error = null) => {
    const currentSession = getSessionByWindowId(normalizedWindowId)
    if (isSessionAlreadyMissing(currentSession)) {
      return false
    }

    await dispatchWatchCommand('watch.file-missing', {
      observedAt: nextObservedAt(),
      error,
    })
    return true
  }

  try {
    const exists = await fs.pathExists(documentPath)
    if (!exists) {
      return await dispatchMissingIfNeeded()
    }

    const diskContent = await fs.readFile(documentPath, 'utf-8')
    let diskStat = null
    try {
      diskStat = await fs.stat(documentPath)
    } catch {
      // 对账里的 stat 只是附属信息，失败时不能盖过真实读盘结果。
    }

    if (getSessionByWindowId(normalizedWindowId)?.documentSource?.exists === false) {
      await dispatchWatchCommand('watch.file-restored', {
        observedAt: nextObservedAt(),
        diskContent,
        diskStat,
      })
    }

    await dispatchWatchCommand('watch.file-changed', {
      observedAt: nextObservedAt(),
      diskContent,
      diskStat,
    })
    return true
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return await dispatchMissingIfNeeded(error)
    }

    await dispatchWatchCommand('watch.error', {
      error,
    }, {
      publishSnapshotChanged: 'always',
    })
    return false
  }
}

function destroyWindowSilently(win) {
  if (!win) {
    return false
  }

  try {
    if (typeof win.isDestroyed === 'function' && win.isDestroyed()) {
      return false
    }

    win.destroy?.()
    return true
  } catch {
    return false
  }
}

function rollbackCreatedWindow({
  windowId,
  session,
  win,
  preserveSession = false,
}) {
  void stopDirectoryWatch(windowId)
  stopExternalWatch(windowId)
  // 迁移场景的会话属于用户正在编辑的文档，只能解绑窗口，不能销毁。
  if (session?.sessionId && !preserveSession) {
    const { store } = ensureSessionRuntimeInitialized()
    store.destroySession(session.sessionId)
  }
  deleteEditorWin(windowId)
  destroyWindowSilently(win)
}

async function continueWindowClose(windowId) {
  const normalizedWindowId = normalizeWindowId(windowId)
  const win = getWindowById(normalizedWindowId)
  if (!isWindowAlive(win)) {
    return false
  }

  await refreshRecentOrderBeforeClose(normalizedWindowId)
  const liveWin = getWindowById(normalizedWindowId)
  if (!isWindowAlive(liveWin) || findRegisteredWindowIdByWin(liveWin) !== normalizedWindowId) {
    return false
  }

  setAllowImmediateClose(normalizedWindowId, true)
  liveWin.close()
  return true
}

function requestForceClose(windowId) {
  const normalizedWindowId = normalizeWindowId(windowId)
  const win = getWindowById(normalizedWindowId)
  if (!normalizedWindowId || !isWindowAlive(win)) {
    return false
  }

  setForceCloseRequested(normalizedWindowId, true)
  return true
}

function createSaveBeforeSwitchFailedResult(documentPath) {
  return {
    ok: false,
    reason: 'save-before-switch-failed',
    path: documentPath || null,
  }
}

function createSaveBeforeSwitchCancelledResult(documentPath) {
  return {
    ok: false,
    reason: 'save-before-switch-cancelled',
    path: documentPath || null,
  }
}

function createOpenCurrentWindowSwitchFailedResult(documentPath) {
  return {
    ok: false,
    reason: 'open-current-window-switch-failed',
    path: documentPath || null,
  }
}

function createSourceSessionChangedResult(documentPath) {
  return {
    ok: false,
    reason: 'source-session-changed',
    path: documentPath || null,
  }
}

async function isReadableRegularFile(documentPath) {
  try {
    const stat = await fs.stat(documentPath)
    if (stat?.isFile?.() !== true) {
      return {
        ok: false,
        reason: 'open-target-not-file',
        path: documentPath || null,
      }
    }
  } catch {
    return {
      ok: false,
      reason: 'open-target-not-file',
      path: documentPath || null,
    }
  }

  try {
    const content = await fs.readFile(documentPath, 'utf-8')
    return {
      ok: true,
      path: documentPath,
      content,
    }
  } catch {
    return createOpenTargetReadFailedResult(documentPath)
  }
}

async function validateSwitchTarget(documentPath) {
  const normalizedDocumentPath = resolveDocumentOpenPath(documentPath)
  if (!normalizedDocumentPath) {
    return {
      ok: false,
      reason: 'open-target-missing',
      path: null,
    }
  }

  if (!await fs.pathExists(normalizedDocumentPath)) {
    return {
      ok: false,
      reason: 'open-target-missing',
      path: normalizedDocumentPath,
    }
  }

  if (!isMarkdownFilePath(normalizedDocumentPath)) {
    return {
      ok: false,
      reason: 'open-target-invalid-extension',
      path: normalizedDocumentPath,
    }
  }

  return await isReadableRegularFile(normalizedDocumentPath)
}

function matchesExpectedSourceSnapshot(windowId, {
  expectedSessionId = null,
  expectedRevision,
} = {}) {
  const snapshot = getSessionSnapshot(windowId)
  if (!snapshot) {
    return false
  }

  if (typeof expectedSessionId === 'string'
    && expectedSessionId
    && snapshot.sessionId !== expectedSessionId) {
    return false
  }

  if (expectedRevision !== undefined
    && expectedRevision !== null
    && snapshot.revision !== expectedRevision) {
    return false
  }

  return true
}

function hasValidOpenCurrentWindowExecutePayload({
  switchPolicy = null,
  expectedSessionId = null,
  expectedRevision,
} = {}) {
  return OPEN_CURRENT_WINDOW_SWITCH_POLICY_SET.has(switchPolicy)
    && typeof expectedSessionId === 'string'
    && expectedSessionId
    && Number.isFinite(expectedRevision)
}

async function prepareOpenPathInCurrentWindow(windowId, targetPath, options = {}) {
  const normalizedWindowId = normalizeWindowId(windowId)
  const targetWin = getWindowById(normalizedWindowId)
  if (!normalizedWindowId || !isWindowAlive(targetWin)) {
    return {
      ok: false,
      reason: 'window-not-found',
      path: targetPath || null,
    }
  }

  const existingTabResult = await resolveOpenExistingTab(targetPath, normalizedWindowId)
  if (existingTabResult) {
    return {
      ...existingTabResult,
      decision: existingTabResult.reason,
      sourceSessionId: options.sourceSessionId || null,
      sourceRevision: options.sourceRevision,
    }
  }

  // “在当前窗口打开”实际是**新增标签**：
  // switchSessionInCurrentWindow 会新建会话并追加到标签列表，当前文档继续作为后台标签存在。
  // 既然不替换、不丢弃任何内容，就不该再问“是否先保存当前文件”。
  return {
    ok: true,
    decision: 'ready-to-switch',
    path: targetPath || null,
    sourceSessionId: options.sourceSessionId || null,
    sourceRevision: options.sourceRevision,
  }
}

function assertExternalWatchStarted(watchStartResult) {
  if (watchStartResult === false || watchStartResult?.ok === false) {
    throw watchStartResult?.error || new Error('external watch start failed')
  }
}

async function rollbackCurrentWindowSessionSwitch(windowId, {
  previousSession,
  nextSession,
}) {
  const normalizedWindowId = normalizeWindowId(windowId)
  if (!normalizedWindowId || !previousSession?.sessionId) {
    return false
  }

  const runtime = ensureSessionRuntimeInitialized()

  try {
    await stopDirectoryWatch(normalizedWindowId)
  } catch {}
  // 只停新会话的监听：上一个会话的监听必须继续活着，它已经变成后台标签。
  try {
    stopExternalWatch(normalizedWindowId, nextSession?.sessionId)
  } catch {}

  if (nextSession?.sessionId && runtime.store.getSession(nextSession.sessionId)) {
    runtime.store.destroySession(nextSession.sessionId)
  }

  bindSessionForWindow(normalizedWindowId, previousSession)

  try {
    await rebindDirectoryWatchForSession(normalizedWindowId, previousSession)
  } catch {}
  try {
    assertExternalWatchStarted(startExternalWatch(normalizedWindowId, previousSession?.sessionId))
  } catch {}

  return true
}

async function switchSessionInCurrentWindow(windowId, {
  documentPath,
  content,
  trigger = 'user',
  groupId = null,
}) {
  const normalizedWindowId = normalizeWindowId(windowId)
  if (!normalizedWindowId) {
    return {
      ok: false,
      reason: 'window-not-found',
      path: documentPath || null,
    }
  }

  const previousSession = getSessionByWindowId(normalizedWindowId)

  await stopDirectoryWatch(normalizedWindowId)

  const nextSession = createInitialSession({
    sessionId: commonUtil.createId(),
    filePath: documentPath,
    exists: true,
    content,
    isRecent: false,
  })

  try {
    registerSessionForWindow(normalizedWindowId, nextSession, groupId)
    const directoryRebindResult = await rebindDirectoryWatchForSession(normalizedWindowId, nextSession)
    if (directoryRebindResult?.ok === false) {
      throw directoryRebindResult.error || new Error(directoryRebindResult.reason || 'directory watch rebind failed')
    }
    assertExternalWatchStarted(startExternalWatch(normalizedWindowId, nextSession.sessionId))

    const reconcileResult = await reconcileOpenedDocumentAgainstDisk(normalizedWindowId, documentPath)
    if (reconcileResult === false) {
      throw new Error('open current window reconcile failed')
    }
  } catch {
    await rollbackCurrentWindowSessionSwitch(normalizedWindowId, {
      previousSession,
      nextSession,
    })
    return createOpenCurrentWindowSwitchFailedResult(documentPath)
  }

  // 多标签：“在当前窗口打开”不再替换会话，上一个文档留在标签栏里，
  // 它的外部监听也继续活着（后台标签同样要响应外部变更）。
  await refreshRecentOrderAfterOpen(documentPath)
  await persistCurrentTabGroup(normalizedWindowId)

  return {
    ok: true,
    reason: 'opened',
    path: documentPath || null,
    trigger,
    snapshot: getSessionSnapshot(normalizedWindowId),
  }
}

// 顶替当前标签时用的两个小工具：记住被顶替标签在本栏里的下标、
// 把切换后的新标签挪回那个位置（店里没有「同位置替换」的 store 原语，
// 用「先关旧、再重排」两步实现，失败也只是位置不理想，不影响文档内容）。
function resolveSessionIndexInWindow(windowId, sessionId) {
  if (!sessionId)
    return -1
  const { store } = ensureSessionRuntimeInitialized()
  const groupId = store.getGroupIdBySessionId?.(sessionId)
  if (!groupId)
    return -1
  const sessionIds = store.getSessionIdsByGroupId?.({ windowId, groupId }) || []
  return sessionIds.indexOf(sessionId)
}

function moveActiveSessionToIndexInWindow(windowId, targetIndex) {
  if (!Number.isInteger(targetIndex) || targetIndex < 0)
    return false
  const { store } = ensureSessionRuntimeInitialized()
  const activeSessionId = store.getActiveSessionIdByWindowId?.(windowId)
  if (!activeSessionId)
    return false
  const groupId = store.getGroupIdBySessionId?.(activeSessionId)
  if (!groupId)
    return false
  const sessionIds = [...(store.getSessionIdsByGroupId?.({ windowId, groupId }) || [])]
  const currentIndex = sessionIds.indexOf(activeSessionId)
  if (currentIndex < 0)
    return false
  const boundedIndex = Math.min(targetIndex, sessionIds.length - 1)
  if (currentIndex === boundedIndex)
    return true
  sessionIds.splice(currentIndex, 1)
  sessionIds.splice(boundedIndex, 0, activeSessionId)
  store.reorderGroupSessions?.({ windowId, groupId, sessionIds })
  // 重排只改内存，必须自己把快照推给渲染层：否则渲染层看到的还是
  // 「关旧标签时」那一版顺序（新标签在队尾），用户会看到标签跳了一下。
  publishSnapshotChanged(windowId)
  persistCurrentTabGroup(windowId).catch(() => {})
  return true
}

async function openDocumentInCurrentWindow(windowId, targetPath, options = {}) {
  const normalizedWindowId = normalizeWindowId(windowId)
  const targetWin = getWindowById(normalizedWindowId)
  if (!normalizedWindowId || !isWindowAlive(targetWin)) {
    return {
      ok: false,
      reason: 'window-not-found',
      path: targetPath || null,
    }
  }

  // execute 阶段必须只接受完成预判后的完整协议，
  // 缺失 switchPolicy / expected session 信号时一律拒绝，避免静默退回直接切换。
  if (!hasValidOpenCurrentWindowExecutePayload(options)) {
    return createSourceSessionChangedResult(targetPath)
  }

  if (!matchesExpectedSourceSnapshot(normalizedWindowId, {
    expectedSessionId: options.expectedSessionId || null,
    expectedRevision: options.expectedRevision,
  })) {
    return createSourceSessionChangedResult(targetPath)
  }

  const currentSnapshot = getSessionSnapshot(normalizedWindowId)
  const currentDocumentPath = currentSnapshot?.isRecentMissing === true
    ? null
    : currentSnapshot?.resourceContext?.documentPath || null
  if (toComparableDocumentPath(currentDocumentPath) === toComparableDocumentPath(targetPath)) {
    return {
      ok: true,
      reason: 'noop-current-file',
      path: targetPath || null,
    }
  }

  const focusedExistingTabResult = await resolveOpenExistingTab(targetPath, normalizedWindowId)
  if (focusedExistingTabResult) {
    return focusedExistingTabResult
  }

  let validationResult = await validateSwitchTarget(targetPath)
  if (validationResult.ok !== true) {
    return validationResult
  }

  // 「在当前标签里打开」要记住被顶替的标签：先切换、成功后再关掉它。
  // 顺序不能反——万一切换失败回滚，旧标签必须还在，用户不会丢文档。
  const replaceTargetSessionId = options.switchPolicy === 'replace-active'
    ? (getSessionByWindowId(normalizedWindowId)?.sessionId || null)
    : null
  // 旧标签在原标签组里的位置：新标签要落回同一个位置，否则用户看到的是
  // 「旧标签消失、新标签被追加到队尾」，和 Obsidian 的顶替手感不一样。
  const replaceTargetIndex = replaceTargetSessionId
    ? resolveSessionIndexInWindow(normalizedWindowId, replaceTargetSessionId)
    : -1

  if (options.switchPolicy === 'save-before-switch' || options.switchPolicy === 'replace-active') {
    // 切换文件是「换一个文档看」，用户没点保存：
    // ① 当前文档没有改动 → 不写盘（省掉无谓的写，也不会有任何提示）；
    // ② 有改动 → 静默保存（数据安全照旧），但不弹「保存成功」，否则切一个弹一次。
    const sourceSession = getSessionByWindowId(normalizedWindowId)
    const sourceDirty = sourceSession ? deriveDocumentSnapshot(sourceSession).dirty === true : false
    if (sourceDirty) {
      const saveResult = await executeDocumentSaveCommandWithDispatcherDetailed(
        normalizedWindowId,
        createRuntimeDispatchAdapter(normalizedWindowId, ensureSessionRuntimeInitialized()),
        { silent: true },
      )
      if (saveResult.saved !== true) {
        return saveResult.reason === 'cancelled'
          ? createSaveBeforeSwitchCancelledResult(targetPath)
          : createSaveBeforeSwitchFailedResult(targetPath)
      }
    }

    // save-before-switch 可能等待用户较久。
    // 保存完成后需要重新校验目标占用和磁盘状态，避免沿用保存前的旧结论继续切换。
    const refreshedExistingTabResult = await resolveOpenExistingTab(targetPath, normalizedWindowId)
    if (refreshedExistingTabResult) {
      return refreshedExistingTabResult
    }

    validationResult = await validateSwitchTarget(targetPath)
    if (validationResult.ok !== true) {
      return validationResult
    }
  }

  /**
   * 分栏：**先建一个空栏，再让新会话直接落进去**。
   *
   * 这是把「打开 + 建栏 + 归位 + 激活」收进一条命令的关键 —— 三步都在主进程
   * 同一次调用里完成，中间没有任何渲染层可以插进来打断的间隙，
   * 也就没有 `request-invalidated` / 快照延迟 / 焦点竞态这些坑。
   */
  let targetGroupId = typeof options.targetGroupId === 'string' && options.targetGroupId !== ''
    ? options.targetGroupId
    : null
  if (options.createGroup === true) {
    const { store } = ensureSessionRuntimeInitialized()
    const existingGroupIds = store.getGroupIdsByWindowId?.(normalizedWindowId) || []
    if (existingGroupIds.length < 4) {
      let nextIndex = existingGroupIds.length + 1
      let newGroupId = `group-${nextIndex}`
      while (existingGroupIds.includes(newGroupId)) {
        nextIndex += 1
        newGroupId = `group-${nextIndex}`
      }
      const targetIndex = targetGroupId ? existingGroupIds.indexOf(targetGroupId) : existingGroupIds.length - 1
      const baseIndex = targetIndex >= 0 ? targetIndex : existingGroupIds.length - 1
      const insertAt = Number.isInteger(options.insertAt) ? options.insertAt : baseIndex + 1
      store.createGroup({ windowId: normalizedWindowId, groupId: newGroupId, insertAt })
      targetGroupId = newGroupId
    }
  }

  const switchResult = await switchSessionInCurrentWindow(normalizedWindowId, {
    documentPath: validationResult.path,
    content: validationResult.content,
    trigger: options.trigger || 'user',
    groupId: targetGroupId,
  })

  // 只有「在当前标签里打开」才回收旧标签。
  // 旧标签可能因为去重、或者切换过程中被用户手动关掉而已经不存在，所以这里要重新确认。
  if (switchResult?.ok === true && replaceTargetSessionId) {
    const { store } = ensureSessionRuntimeInitialized()
    const remainingSessionIds = store.getSessionIdsByWindowId?.(normalizedWindowId) || []
    if (remainingSessionIds.length > 1 && remainingSessionIds.includes(replaceTargetSessionId)) {
      await closeTabInWindow(normalizedWindowId, replaceTargetSessionId)
      moveActiveSessionToIndexInWindow(normalizedWindowId, replaceTargetIndex)
      return {
        ...switchResult,
        replacedSessionId: replaceTargetSessionId,
        snapshot: getSessionSnapshot(normalizedWindowId),
      }
    }
  }

  return switchResult
}

function dispatchCommandStateOnly(windowId, command, payload, options = {}) {
  const normalizedWindowId = normalizeWindowId(windowId)
  if (!normalizedWindowId) {
    return null
  }

  const { commandService } = ensureSessionRuntimeInitialized()
  const publishSnapshotMode = options.publishSnapshotChanged || 'always'
  const previousSnapshot = publishSnapshotMode === 'if-changed'
    ? getSessionSnapshot(normalizedWindowId)
    : null
  const result = commandService.dispatch({
    windowId: normalizedWindowId,
    // 后台标签的外部变更等事件需要把命令定向到自己的会话。
    sessionId: options.sessionId || null,
    command,
    payload,
  })
  syncWindowStateFromSession(normalizedWindowId, result.session)
  const nextSnapshot = result?.snapshot || getSessionSnapshot(normalizedWindowId)
  if (publishSnapshotMode === 'always'
    || getSnapshotSignature(previousSnapshot) !== getSnapshotSignature(nextSnapshot)) {
    publishSnapshotChanged(normalizedWindowId, nextSnapshot)
  }
  return result
}

function getSaveDialogTarget() {
  const selectedPath = dialog.showSaveDialogSync({
    title: 'Save',
    filters: [
      { name: 'Markdown File', extensions: MARKDOWN_FILE_EXTENSION_LIST },
    ],
  })
  return appendMarkdownExtension(selectedPath)
}

function getCopyDialogTarget() {
  const selectedPath = dialog.showSaveDialogSync({
    title: 'Save As',
    filters: [
      { name: 'Markdown File', extensions: MARKDOWN_FILE_EXTENSION_LIST },
    ],
  })
  return appendMarkdownExtension(selectedPath)
}

async function dispatchCommand(windowId, command, payload, options = {}) {
  const normalizedWindowId = normalizeWindowId(windowId)
  const result = dispatchCommandStateOnly(normalizedWindowId, command, payload, options)
  if (!result) {
    return null
  }
  await applyEffects(normalizedWindowId, result.effects)
  return result
}

/**
 * 解析 watcher 作用的会话。
 *
 * 显式给出 sessionId 时必须用它：后台标签的保存不能去重绑活动会话的监听，
 * 否则会把活动会话的 watcher 指向别人的文件。
 */
function resolveWatchSession(windowId, sessionId) {
  const normalizedWindowId = normalizeWindowId(windowId)
  const { store } = ensureSessionRuntimeInitialized()
  const resolvedSessionId = typeof sessionId === 'string' && sessionId !== ''
    ? sessionId
    : (getSessionByWindowId(normalizedWindowId)?.sessionId || null)
  return resolvedSessionId ? store.getSession(resolvedSessionId) : null
}

function shouldRebindExternalWatchAfterSave(windowId, sessionId) {
  const normalizedWindowId = normalizeWindowId(windowId)
  const win = getWindowById(normalizedWindowId)
  if (!isWindowAlive(win)) {
    return false
  }

  if (findRegisteredWindowIdByWin(win) !== normalizedWindowId) {
    return false
  }

  const session = resolveWatchSession(normalizedWindowId, sessionId)
  return Boolean(session?.documentSource?.path)
}

function getExternalWatchContext(windowId, sessionId) {
  const session = resolveWatchSession(windowId, sessionId)
  if (!session) {
    return {
      bindingToken: null,
      watchingPath: null,
    }
  }

  return {
    // execute-save 内嵌的 watcher 重绑必须绑定到 save.succeeded 之后
    // 命令层已经确认过的最新 token/path，不能再让 effect 层自己猜。
    bindingToken: Number.isFinite(session.watchRuntime?.bindingToken)
      ? session.watchRuntime.bindingToken
      : null,
    watchingPath: session.watchRuntime?.watchingPath
      || session.documentSource?.path
      || null,
  }
}

function focusWindow(windowId) {
  const win = getWindowById(windowId)
  if (!isWindowAlive(win)) {
    return false
  }

  if (typeof win.isMinimized === 'function' && win.isMinimized()) {
    win.restore?.()
  }
  win.show?.()
  win.focus?.()
  return true
}

/**
 * 记录最近获得焦点的窗口。
 * 窗口销毁后不主动清理，读取时用 `resolveTargetEditorWindowId` 统一校验存活。
 *
 * @param {string | null | undefined} windowId
 */
function setLastActiveEditorWindowId(windowId) {
  const normalizedWindowId = normalizeWindowId(windowId)

  if (normalizedWindowId) {
    lastActiveEditorWindowId = normalizedWindowId
  }
}

/**
 * 解析“新标签应该开在哪个窗口”。
 *
 * 优先最近获得焦点的编辑窗口；它已经不存在（用户关掉了）时退回第一个存活窗口。
 * 一个窗口都没有时返回 null，由调用方决定新建窗口。
 *
 * @returns {string | null} 返回目标窗口 id；没有可用窗口时返回 null。
 */
function resolveTargetEditorWindowId() {
  const aliveWindowIdList = listWindows()
    .map(win => findRegisteredWindowIdByWin(win))
    .filter(windowId => Boolean(windowId))

  if (aliveWindowIdList.length === 0) {
    return null
  }

  if (lastActiveEditorWindowId && aliveWindowIdList.includes(lastActiveEditorWindowId)) {
    return lastActiveEditorWindowId
  }

  return aliveWindowIdList[0]
}

/**
 * 按文档路径查找「已经打开该文档」的标签页。
 *
 * 这是全应用唯一的「同一文档是否已经打开」判定：按路径查全局会话表，
 * 再通过 store 的会话 → 窗口映射拿到所在窗口（包含后台标签），
 * 因此跨窗口去重与窗口内标签去重共用同一套语义，不会出现
 * “某个入口认得出重复、另一个入口又开一份”的分叉。
 *
 * @param {string} targetPath
 * @returns {{ windowId: string, sessionId: string } | null} 未命中时返回 null。
 */
function findOpenDocumentTab(targetPath) {
  const normalizedTargetPath = resolveDocumentOpenPath(targetPath)
  if (!normalizedTargetPath) {
    return null
  }

  const { store } = ensureSessionRuntimeInitialized()
  const existedSession = store.findSessionByComparablePath(normalizedTargetPath)
  if (!existedSession) {
    return null
  }

  // 会话到窗口的映射以 store 为准：它包含窗口内的**后台标签**。
  // 窗口注册表只记活动会话，用它查会把后台标签当成“没打开”。
  const existedWindowId = store.getWindowIdBySessionId?.(existedSession.sessionId)
    || findRegisteredWindowIdBySessionId(existedSession.sessionId)
  if (!existedWindowId) {
    return null
  }

  return {
    windowId: existedWindowId,
    sessionId: existedSession.sessionId,
  }
}

/**
 * 把「已经打开该文档」的窗口拉到前台，并把该窗口的活动标签切到对应标签。
 *
 * 聚焦与激活必须成对发生：只聚焦会让用户停在同窗口的另一个标签上，
 * 只激活标签又看不到别的窗口。所以副作用只保留这一个入口。
 *
 * @param {string} targetPath
 * @returns {Promise<{ windowId: string, sessionId: string } | null>} 未命中时返回 null。
 */
async function focusOpenDocumentTab(targetPath) {
  const hit = findOpenDocumentTab(targetPath)
  if (!hit) {
    return null
  }

  await activateTabInWindow(hit.windowId, hit.sessionId)
  focusWindow(hit.windowId)
  return hit
}

/**
 * 按文档路径在**指定窗口内部**查找已打开的标签。
 *
 * 与 `findOpenDocumentTab` 的区别：范围只限这一个窗口。产品规则是
 * 「不同窗口互不影响，同一个文件可以同时在多个窗口里各开一个标签」，
 * 所以带去重判定的是本窗口，而不是全应用。
 *
 * @param {string} targetPath
 * @param {string} windowId 只在这个窗口里找
 * @returns {{ windowId: string, sessionId: string } | null}
 */
function findOpenDocumentTabInWindow(targetPath, windowId) {
  const normalizedTargetPath = resolveDocumentOpenPath(targetPath)
  const normalizedWindowId = normalizeWindowId(windowId)
  if (!normalizedTargetPath || !normalizedWindowId) {
    return null
  }

  const { store } = ensureSessionRuntimeInitialized()
  const comparablePath = toComparableDocumentPath(normalizedTargetPath)
  const sessionList = store.getSessionsByWindowId?.(normalizedWindowId) || []
  const hit = sessionList.find(session => (
    toComparableDocumentPath(session?.documentSource?.path || null) === comparablePath
  ))

  return hit ? { windowId: normalizedWindowId, sessionId: hit.sessionId } : null
}

/**
 * 在指定窗口内部聚焦已打开该文档的标签（不跨窗口抢焦点）。
 *
 * @param {string} targetPath
 * @param {string} windowId
 * @returns {Promise<{ windowId: string, sessionId: string } | null>}
 */
async function focusOpenDocumentTabInWindow(targetPath, windowId) {
  const hit = findOpenDocumentTabInWindow(targetPath, windowId)
  if (!hit) {
    return null
  }

  await activateTabInWindow(hit.windowId, hit.sessionId)
  focusWindow(hit.windowId)
  return hit
}

/**
 * 把「已打开文档」的命中结果统一翻译成打开结果。
 *
 * 命中当前窗口 → `activated-existing-tab`：用户本来就在这个窗口，不需要提示；
 * 命中其它窗口 → `focused-existing-window`：渲染层会提示已切到那个窗口。
 */
function createOpenExistingTabResult(targetPath, { windowId, sessionId }, currentWindowId) {
  const sameWindow = normalizeWindowId(windowId) === normalizeWindowId(currentWindowId)
  return {
    ok: true,
    reason: sameWindow ? 'activated-existing-tab' : 'focused-existing-window',
    path: targetPath || null,
    windowId,
    sessionId,
  }
}

/**
 * 目标文档已经打开时，聚焦并激活对应标签，返回统一打开结果；否则返回 null。
 *
 * 所有“打开某个路径”的入口都必须先经过这里，否则去重规则会散落成多份实现。
 *
 * @param {string} targetPath
 * @param {string} currentWindowId 发起打开的窗口，用于区分“本窗口标签”与“其它窗口”。
 */
async function resolveOpenExistingTab(targetPath, currentWindowId) {
  // 有窗口上下文时只在本窗口内去重：其它窗口开着同一个文件与本窗口无关，
  // 用户要求「不同窗口互不影响，同一文件可在多个窗口同时打开」。
  // 没有窗口上下文（例如「在新窗口打开」）仍按全局判断，避免用户误开一堆重复窗口。
  const hit = currentWindowId
    ? await focusOpenDocumentTabInWindow(targetPath, currentWindowId)
    : await focusOpenDocumentTab(targetPath)
  return hit ? createOpenExistingTabResult(targetPath, hit, currentWindowId) : null
}

/**
 * 把一个文档作为**新标签**开进指定窗口。
 *
 * 与 `document.open-path-in-current-window` 的区别：那条命令带 switchPolicy / expected session 协议
 * 并会弹保存确认；新增标签不替换任何已有文档，因此不需要这些协议。
 *
 * 去重规则统一由 `resolveOpenExistingTab()` 裁决：
 * 1. 目标窗口已经开着同一文档 → 激活那个标签
 * 2. 其它窗口已经开着同一文档 → 聚焦那个窗口并切到对应标签，不重复开
 *
 * @param {string} windowId
 * @param {string} targetPath
 * @param {{ trigger?: string }} [options]
 * @returns {Promise<object>} 返回统一打开结果。
 */
async function openDocumentTabInWindow(windowId, targetPath, options = {}) {
  const normalizedWindowId = normalizeWindowId(windowId)
  const targetWin = getWindowById(normalizedWindowId)

  if (!normalizedWindowId || !isWindowAlive(targetWin)) {
    return {
      ok: false,
      reason: 'window-not-found',
      path: targetPath || null,
    }
  }

  const existingTabResult = await resolveOpenExistingTab(targetPath, normalizedWindowId)
  if (existingTabResult) {
    return existingTabResult
  }

  const validationResult = await validateSwitchTarget(targetPath)
  if (validationResult.ok !== true) {
    return validationResult
  }

  focusWindow(normalizedWindowId)

  return await switchSessionInCurrentWindow(normalizedWindowId, {
    documentPath: validationResult.path,
    content: validationResult.content,
    trigger: options.trigger || 'second-instance',
  })
}

function createCloseHostController(windowId) {
  return {
    requestForceClose: () => requestForceClose(windowId),
    continueWindowClose: () => continueWindowClose(windowId),
    finalizeWindowClose: () => finalizeWindowClose(windowId),
    getClosedManualRequestCompletions: () => getClosedManualRequestCompletions(windowId),
  }
}

/**
 * 把窗口的活动会话切到指定标签。
 *
 * 标签切换不只是换 store 指针：窗口注册表、文件管理目录监听、
 * 以及推给渲染层的快照都必须跟着换，否则侧边栏和标题栏会停留在旧文档上。
 */
async function activateTabInWindow(windowId, sessionId) {
  const normalizedWindowId = normalizeWindowId(windowId)
  const { store } = ensureSessionRuntimeInitialized()
  const session = sessionId ? store.getSession(sessionId) : null
  if (!normalizedWindowId || !session) {
    return false
  }

  store.activateSession({
    windowId: normalizedWindowId,
    sessionId,
  })
  getWindowRegistry().activateSession?.({
    windowId: normalizedWindowId,
    sessionId,
  })
  syncWindowStateFromSession(normalizedWindowId, session)

  try {
    await rebindDirectoryWatchForSession(normalizedWindowId, session)
  }
  catch {}

  publishSnapshotChanged(normalizedWindowId)
  // 活动标签属于标签组的一部分，切标签也要写盘。
  await persistCurrentTabGroup(normalizedWindowId)
  return true
}

/**
 * 新建标签组（分栏）的落地动作。
 *
 * 组结构由命令层写进 store，这里只补两件必须成对发生的事：
 * 1. 注册表建同构的组，否则“store 说在 A 栏、registry 说在 B 栏”会错位；
 * 2. 广播快照 + 写盘，让渲染层立刻多出一栏、重启后布局还在。
 * 新栏是空栏，不需要切会话，也不需要重绑目录监听。
 */
async function createGroupInWindow(windowId, groupId) {
  const normalizedWindowId = normalizeWindowId(windowId)
  const { store } = ensureSessionRuntimeInitialized()
  if (!normalizedWindowId || !groupId) {
    return false
  }

  if (typeof store.createGroup === 'function') {
    store.createGroup({ windowId: normalizedWindowId, groupId })
  }
  getWindowRegistry().createGroup?.({
    windowId: normalizedWindowId,
    groupId,
  })

  publishSnapshotChanged(normalizedWindowId)
  await persistCurrentTabGroup(normalizedWindowId)
  return true
}

/**
 * 切换焦点栏的落地动作。
 *
 * 焦点栏决定“窗口级动作落到哪一份文档”：标题、文件树、目录监听、
 * 顶部工具栏都读窗口级活动会话，所以换焦点后必须重绑目录监听并广播快照。
 */
async function activateGroupInWindow(windowId, groupId) {
  const normalizedWindowId = normalizeWindowId(windowId)
  const { store } = ensureSessionRuntimeInitialized()
  if (!normalizedWindowId || !groupId) {
    return false
  }

  const groupIds = store.getGroupIdsByWindowId?.(normalizedWindowId) || []
  if (!groupIds.includes(groupId)) {
    return false
  }

  if (typeof store.activateGroup === 'function') {
    store.activateGroup({ windowId: normalizedWindowId, groupId })
  }
  getWindowRegistry().activateGroup?.({
    windowId: normalizedWindowId,
    groupId,
  })

  // 聚焦栏可能是空栏，窗口级活动会话会退到第一个有文档的栏；
  // 拿不到就只换焦点，不动标题与目录监听。
  const focusedSession = store.getSessionByWindowId?.(normalizedWindowId) || null
  if (focusedSession) {
    syncWindowStateFromSession(normalizedWindowId, focusedSession)
    try {
      await rebindDirectoryWatchForSession(normalizedWindowId, focusedSession)
    }
    catch {}
  }

  publishSnapshotChanged(normalizedWindowId)
  await persistCurrentTabGroup(normalizedWindowId)
  return true
}

/**
 * 标签换栏的落地动作。
 *
 * session 不复制、不销毁，只换归属标签组；如果换走的是当前窗口活动会话，
 * 窗口级指针与目录监听要跟着重算，否则文件树会停在被搬走的目录上。
 */
async function moveSessionToGroupInWindow(windowId, sessionId, groupId) {
  const normalizedWindowId = normalizeWindowId(windowId)
  const { store } = ensureSessionRuntimeInitialized()
  const session = sessionId ? store.getSession(sessionId) : null
  if (!normalizedWindowId || !session || !groupId) {
    return false
  }

  const groupIds = store.getGroupIdsByWindowId?.(normalizedWindowId) || []
  if (!groupIds.includes(groupId)) {
    return false
  }

  if (typeof store.moveSessionToGroup === 'function') {
    store.moveSessionToGroup({
      sessionId,
      windowId: normalizedWindowId,
      groupId,
    })
  }
  getWindowRegistry().moveSessionToGroup?.({
    sessionId,
    windowId: normalizedWindowId,
    groupId,
  })

  const focusedSession = store.getSessionByWindowId?.(normalizedWindowId) || null
  if (focusedSession) {
    syncWindowStateFromSession(normalizedWindowId, focusedSession)
    try {
      await rebindDirectoryWatchForSession(normalizedWindowId, focusedSession)
    }
    catch {}
  }

  publishSnapshotChanged(normalizedWindowId)
  await persistCurrentTabGroup(normalizedWindowId)
  return true
}

/**
 * 关栏的落地动作。
 *
 * 组已经被摘除（空栏直接摘、有文档的栏走完批量关标签后自然消失），
 * 这里只需要广播快照并写盘；目录监听由关标签链路负责重绑。
 */
async function closeGroupInWindow(windowId) {
  const normalizedWindowId = normalizeWindowId(windowId)
  if (!normalizedWindowId) {
    return false
  }

  publishSnapshotChanged(normalizedWindowId)
  await persistCurrentTabGroup(normalizedWindowId)
  return true
}

/**
 * 关掉一个标签页。
 *
 * 关标签只销毁这个会话，其他标签原封不动；活动指针交给相邻标签。
 * 如果关掉的是最后一个标签，按“关最后一个标签 = 关窗口”的约定关窗口。
 */
async function closeTabInWindow(windowId, sessionId) {
  const normalizedWindowId = normalizeWindowId(windowId)
  const { store } = ensureSessionRuntimeInitialized()
  const session = sessionId ? store.getSession(sessionId) : null
  if (!normalizedWindowId || !session) {
    return false
  }

  stopExternalWatch(normalizedWindowId, sessionId)

  // 关标签也写 recent：刚关掉的文件应该浮到“最近文件”顶部，
  // 因为那一刻正是用户最想从菜单里把它找回来的时候。
  const closingDocumentPath = session.documentSource?.path || null
  if (closingDocumentPath) {
    try {
      await recent.add(closingDocumentPath)
    }
    catch {}
  }

  store.destroySession(sessionId)
  getWindowRegistry().removeSession?.({
    windowId: normalizedWindowId,
    sessionId,
  })

  const nextActiveSession = store.getSessionByWindowId(normalizedWindowId)
  if (!nextActiveSession) {
    return await continueWindowClose(normalizedWindowId)
  }

  getWindowRegistry().activateSession?.({
    windowId: normalizedWindowId,
    sessionId: nextActiveSession.sessionId,
  })
  syncWindowStateFromSession(normalizedWindowId, nextActiveSession)

  try {
    await rebindDirectoryWatchForSession(normalizedWindowId, nextActiveSession)
  }
  catch {}

  publishSnapshotChanged(normalizedWindowId)
  await persistCurrentTabGroup(normalizedWindowId)
  return true
}

/**
 * 批量关掉一组标签页。
 *
 * 用于“关闭其他 / 关闭右侧”：整个操作只广播一次快照，
 * 因此渲染层不会看到“活动标签来回跳”的中间态。
 *
 * 脏标签由命令层提前过滤，这里只负责落地销毁。
 */
async function closeTabsInWindow(windowId, sessionIds) {
  const normalizedWindowId = normalizeWindowId(windowId)
  const { store } = ensureSessionRuntimeInitialized()
  if (!normalizedWindowId) {
    return false
  }

  const windowSessionIds = store.getSessionIdsByWindowId?.(normalizedWindowId) || []
  const targetSessionIds = Array.isArray(sessionIds)
    ? sessionIds.filter(sessionId => typeof sessionId === 'string' && windowSessionIds.includes(sessionId))
    : []
  if (targetSessionIds.length === 0) {
    return false
  }

  // 先算好关闭后应该停在哪个标签，再逐个销毁：
  // 销毁过程会临时改动活动指针，但只要不推快照，渲染层就看不到中间态。
  const previousActiveSessionId = store.getActiveSessionIdByWindowId?.(normalizedWindowId) ?? null
  const remainingSessionIds = windowSessionIds.filter(sessionId => !targetSessionIds.includes(sessionId))
  const nextActiveSessionId = resolveNextActiveSessionId({
    windowSessionIds,
    remainingSessionIds,
    previousActiveSessionId,
  })

  for (const sessionId of targetSessionIds) {
    const session = store.getSession(sessionId)
    if (!session) {
      continue
    }

    stopExternalWatch(normalizedWindowId, sessionId)

    // 与单个关闭保持一致：关掉的标签也要写 recent
    const closingDocumentPath = session.documentSource?.path || null
    if (closingDocumentPath) {
      try {
        await recent.add(closingDocumentPath)
      }
      catch {}
    }

    store.destroySession(sessionId)
    getWindowRegistry().removeSession?.({
      windowId: normalizedWindowId,
      sessionId,
    })
  }

  const nextActiveSession = nextActiveSessionId ? store.getSession(nextActiveSessionId) : null
  if (!nextActiveSession) {
    return await continueWindowClose(normalizedWindowId)
  }

  store.activateSession({
    windowId: normalizedWindowId,
    sessionId: nextActiveSession.sessionId,
  })
  getWindowRegistry().activateSession?.({
    windowId: normalizedWindowId,
    sessionId: nextActiveSession.sessionId,
  })
  syncWindowStateFromSession(normalizedWindowId, nextActiveSession)

  try {
    await rebindDirectoryWatchForSession(normalizedWindowId, nextActiveSession)
  }
  catch {}

  publishSnapshotChanged(normalizedWindowId)
  await persistCurrentTabGroup(normalizedWindowId)
  return true
}

/**
 * 把标签迁移到新窗口。
 *
 * 会话对象本身不销毁：正文、脏状态、保存基线、外部变更待处理态全部随 session 一起过去，
 * 所以脏标签、未命名草稿、recent-missing 标签都能迁移。
 *
 * 唯一带不走的是渲染层的撤销历史（EditorState 在渲染进程里，主进程没有副本），
 * 调用方必须在迁移前把这条限制告知用户。
 *
 * @returns {Promise<string|number|null>} 成功时返回新窗口 id，失败返回 null。
 */
async function moveTabToNewWindow(windowId, sessionId) {
  const normalizedWindowId = normalizeWindowId(windowId)
  const { store } = ensureSessionRuntimeInitialized()
  const session = sessionId ? store.getSession(sessionId) : null
  if (!normalizedWindowId || !session) {
    return null
  }

  const sourceSessionIds = store.getSessionIdsByWindowId?.(normalizedWindowId) || []
  if (!sourceSessionIds.includes(sessionId)) {
    return null
  }

  const documentPath = session.documentSource?.path || null
  // 必须在解绑前取活动指针：解绑后这个值就已经变了。
  const previousActiveSessionId = store.getActiveSessionIdByWindowId?.(normalizedWindowId) ?? null

  // 先从源窗口解绑。
  // store 里一个会话只能属于一个窗口，不解绑就直接绑新窗口会被 addSessionToWindow 拦下。
  stopExternalWatch(normalizedWindowId, sessionId)
  store.removeSessionFromWindow({
    windowId: normalizedWindowId,
    sessionId,
  })
  getWindowRegistry().removeSession?.({
    windowId: normalizedWindowId,
    sessionId,
  })

  let createdWindowId = null
  try {
    createdWindowId = await createNew(documentPath, false, {
      migrateSession: session,
    })
  }
  catch (error) {
    // 建窗口抛错时必须把会话还回源窗口，否则用户文档会凭空消失。
    rebindMigratedSessionToSourceWindow(normalizedWindowId, session)
    throw error
  }

  // 建窗口可能返回失败结果对象（窗口壳加载失败 / 读盘失败），
  // 这种情况下会话还没有归属窗口，必须还回去。
  if (!createdWindowId || !getWindowById(createdWindowId)) {
    rebindMigratedSessionToSourceWindow(normalizedWindowId, session)
    return null
  }

  // 迁移到新窗口后，正文的写入序号权威换到另一个渲染进程，
  // 而那个进程的序号计数器从 0 开始。这里必须把会话侧的 editSeq 一并归零，
  // 否则新窗口的第一条编辑（seq=1）会被当成“过期写入”直接丢弃，表现为“迁过去后打不了字”。
  const migratedSession = store.getSession(sessionId)
  if (migratedSession && Number.isFinite(migratedSession.editorSnapshot?.editSeq)) {
    migratedSession.editorSnapshot.editSeq = 0
  }

  // 源窗口落点：活动标签被移走时按就近规则换一个，
  // 一个标签都不剩就按“关最后一个标签 = 关窗口”关掉源窗口。
  const remainingSessionIds = sourceSessionIds.filter(id => id !== sessionId)
  const nextActiveSessionId = resolveNextActiveSessionId({
    windowSessionIds: sourceSessionIds,
    remainingSessionIds,
    previousActiveSessionId,
  })

  if (!nextActiveSessionId) {
    publishSnapshotChanged(normalizedWindowId)
    await continueWindowClose(normalizedWindowId)
  }
  else {
    const nextActiveSession = store.getSession(nextActiveSessionId)
    store.activateSession({
      windowId: normalizedWindowId,
      sessionId: nextActiveSessionId,
    })
    getWindowRegistry().activateSession?.({
      windowId: normalizedWindowId,
      sessionId: nextActiveSessionId,
    })
    syncWindowStateFromSession(normalizedWindowId, nextActiveSession)

    try {
      await rebindDirectoryWatchForSession(normalizedWindowId, nextActiveSession)
    }
    catch {}

    publishSnapshotChanged(normalizedWindowId)
    await persistCurrentTabGroup(normalizedWindowId)
  }

  // 新窗口侧的目录监听要按新窗口重建；
  // 外部文件监听已经由 createNew 内部的 startExternalWatch 建好了。
  try {
    await rebindDirectoryWatchForSession(createdWindowId, session)
  }
  catch {}
  publishSnapshotChanged(createdWindowId)
  await persistCurrentTabGroup(createdWindowId)

  focusWindow(createdWindowId)
  return createdWindowId
}

/**
 * 建窗口失败时把已迁移的会话还回源窗口。
 *
 * 这里必须同时恢复窗口绑定与外部文件监听，
 * 否则用户会看到标签回来了、但外部修改不再被监听的半死状态。
 */
function rebindMigratedSessionToSourceWindow(sourceWindowId, session) {
  if (!sourceWindowId || !session?.sessionId) {
    return
  }

  bindSessionForWindow(sourceWindowId, session)
  if (session.documentSource?.path) {
    startExternalWatch(sourceWindowId, session.sessionId)
  }
}

function createTabHostController(windowId) {
  return {
    activateTab: sessionId => activateTabInWindow(windowId, sessionId),
    closeTab: sessionId => closeTabInWindow(windowId, sessionId),
    closeTabs: sessionIds => closeTabsInWindow(windowId, sessionIds),
    moveTabToNewWindow: sessionId => moveTabToNewWindow(windowId, sessionId),
    // 多栏并排：标签组维度的四个动作。
    // 与窗口级动作共用同一个 controller，渲染层不需要知道实现差异。
    createGroup: groupId => createGroupInWindow(windowId, groupId),
    activateGroup: groupId => activateGroupInWindow(windowId, groupId),
    moveTabToGroup: (sessionId, groupId) => moveSessionToGroupInWindow(windowId, sessionId, groupId),
    closeGroup: () => closeGroupInWindow(windowId),
    saveAllTabsAndClose: () => saveAllTabsAndClose(windowId),
    saveTabsAndClose: effect => saveTabsAndClose(windowId, effect),
    isSessionDirty: (sessionId) => {
      const { store } = ensureSessionRuntimeInitialized()
      const session = sessionId ? store.getSession(sessionId) : null
      return session ? deriveDocumentSnapshot(session).dirty : false
    },
  }
}

/**
 * 在当前窗口新建一个草稿标签。
 *
 * “新建”不再开新窗口：新窗口保留给“并排查看”这个独立入口。
 */
async function createDraftTab(windowId) {
  const normalizedWindowId = normalizeWindowId(windowId)
  const win = getWindowById(normalizedWindowId)
  if (!normalizedWindowId || !isWindowAlive(win)) {
    return false
  }

  const draftSession = createInitialSession({
    sessionId: commonUtil.createId(),
    filePath: null,
    exists: false,
    content: '',
    isRecent: false,
  })

  registerSessionForWindow(normalizedWindowId, draftSession)
  publishSnapshotChanged(normalizedWindowId)
  await persistCurrentTabGroup(normalizedWindowId)
  return true
}

/**
 * “保存并退出”遇到多个脏标签时，逐个会话保存完再关窗。
 *
 * 关键约束：**不允许切换活动标签**。
 * 旧实现靠 `activate-tab` 把会话推上前台再复用单标签保存，
 * 结果是一次关窗会在界面上把标签刷一遍，中途失败中止时用户面对的是被打乱的视图。
 * 现在每个会话都显式带 sessionId 走保存链路，活动指针全程不变。
 *
 * 任一会话保存失败、或被判定为不可自动保存（无路径 / 外部变更未决），都立即中止关窗。
 */
async function saveAllTabsAndClose(windowId) {
  const normalizedWindowId = normalizeWindowId(windowId)
  const runtime = ensureSessionRuntimeInitialized()
  const { store } = runtime
  const sessionIds = store.getSessionIdsByWindowId?.(normalizedWindowId) || []

  for (const sessionId of sessionIds) {
    const targetSession = store.getSession(sessionId)
    if (!targetSession || deriveDocumentSnapshot(targetSession).dirty !== true) {
      continue
    }

    // 未命名草稿会要求选路径，recent-missing 无文件可写。
    // 自动流程里一弹对话框就不再是“自动”了，直接判为不可保存。
    if (!targetSession.documentSource?.path) {
      await dispatchCommand(normalizedWindowId, 'document.request-close', {
        skipAutoSave: true,
      })
      return false
    }

    // 外部变更未决意味着“谁的内容该赢”还没被用户裁决过，
    // 自动写盘会直接覆盖外部修改。
    if (targetSession.externalRuntime?.pendingExternalChange) {
      await dispatchCommand(normalizedWindowId, 'document.request-close', {
        skipAutoSave: true,
      })
      return false
    }

    const dispatch = createRuntimeDispatchAdapter(normalizedWindowId, runtime)
    const saved = await saveSessionBySessionId(normalizedWindowId, sessionId, dispatch)
    if (saved !== true) {
      // 保存失败也必须给用户一个出口：
      // 直接返回 false 会让窗口永远关不掉（没有“直接退出”的入口）。
      // 这里回到未保存确认态，用户可以选择修复后重试，或明确放弃修改退出。
      await dispatchCommand(normalizedWindowId, 'document.request-close', {
        skipAutoSave: true,
      })
      return false
    }
  }

  return await continueWindowClose(normalizedWindowId)
}

/**
 * 按 sessionId 保存一个会话。
 *
 * 不能走 `executeDocumentSaveCommandWithDispatcher`：那个 facade 只认窗口活动会话，
 * 用于 Ctrl+S；关闭链路要求“不切标签也能保存任意会话”。
 */
async function saveSessionBySessionId(windowId, sessionId, existingDispatch = null) {
  const runtime = ensureSessionRuntimeInitialized()
  const dispatch = existingDispatch || createRuntimeDispatchAdapter(windowId, runtime)

  const saveResult = await dispatch('document.save', null, { sessionId })
  const manualRequestId = saveResult?.manualRequestId || null
  const completion = manualRequestId
    ? await waitForSessionManualSaveCompletion(sessionId, manualRequestId)
    : null
  return completion?.saved === true
}

/**
 * 批量关闭中“先保存再关闭”的收尾。
 *
 * 任一保存失败只跳过该标签，其余照关（与单个关闭的“失败不关、其余继续”一致）；
 * 被跳过的标签保持打开，并汇总成一条提示。
 *
 * @returns {Promise<Array<{sessionId: string, reason: string}>>} 最终未关闭的标签
 */
async function saveTabsAndClose(windowId, effect = {}) {
  const normalizedWindowId = normalizeWindowId(windowId)
  if (!normalizedWindowId) {
    return []
  }

  const { store } = ensureSessionRuntimeInitialized()
  const failedList = []

  for (const sessionId of (Array.isArray(effect.saveSessionIds) ? effect.saveSessionIds : [])) {
    const session = store.getSession(sessionId)
    if (!session || deriveDocumentSnapshot(session).dirty !== true) {
      continue
    }

    const saved = await saveSessionBySessionId(normalizedWindowId, sessionId)
    if (saved !== true) {
      failedList.push({ sessionId, reason: 'save-failed' })
    }
  }

  const failedSessionIdSet = new Set(failedList.map(item => item.sessionId))
  const closeSessionIds = (Array.isArray(effect.closeSessionIds) ? effect.closeSessionIds : [])
    .filter(sessionId => !failedSessionIdSet.has(sessionId))

  if (closeSessionIds.length > 0) {
    await closeTabsInWindow(normalizedWindowId, closeSessionIds)
  }

  return [
    ...(Array.isArray(effect.skipped) ? effect.skipped : []),
    ...failedList,
  ]
}

/**
 * 等待指定会话的一次手动保存请求完成。
 *
 * 与 `waitForManualSaveRequestCompletion` 的区别：那个只认窗口活动会话，
 * 这里必须按 sessionId 精确等待，否则批量保存会等错对象。
 */
async function waitForSessionManualSaveCompletion(sessionId, requestId, { pollIntervalMs = 10 } = {}) {
  if (!sessionId || !requestId) {
    return null
  }

  const { store } = ensureSessionRuntimeInitialized()
  while (true) {
    const session = store.getSession(sessionId)
    if (!session) {
      return null
    }
    const completion = findCompletedManualRequest(session, requestId)
    if (completion) {
      return completion
    }
    await new Promise(resolve => setTimeout(resolve, pollIntervalMs))
  }
}

// ── 关窗口前的正文收敛 ────────────────────────────────────────
//
// 主进程只认 session 里的正文，而每个标签的真实正文常驻在渲染层的 EditorView 里。
// 关窗口时主进程必须反向要求渲染层把脏标签的当前正文推上来，收到 ack 后才能保存。
//
// 这里不用定时器：等待只由“收到 ack”或“对方已经不可能回应”两类事实结束。

const pendingFlushRequestMap = new Map()
const closeFlushPromiseMap = new Map()
let flushRequestSequence = 0

function getPendingFlushRequestMap(windowId, { create = false } = {}) {
  const normalizedWindowId = normalizeWindowId(windowId)
  if (!normalizedWindowId) {
    return null
  }

  let pendingMap = pendingFlushRequestMap.get(normalizedWindowId)
  if (!pendingMap && create) {
    pendingMap = new Map()
    pendingFlushRequestMap.set(normalizedWindowId, pendingMap)
  }
  return pendingMap || null
}

/**
 * 结束该窗口全部挂起的 flush 请求。
 *
 * 只在“渲染层不可能再回应”时调用（进程退出 / webContents 销毁 / 无响应 / 窗口关闭）。
 */
function settlePendingFlushRequests(windowId, resolution) {
  const pendingMap = getPendingFlushRequestMap(windowId)
  if (!pendingMap) {
    return 0
  }

  const resolveList = [...pendingMap.values()]
  pendingMap.clear()
  resolveList.forEach(resolve => resolve(resolution))
  return resolveList.length
}

/**
 * 请求渲染层把指定会话的当前正文推上来。
 *
 * @param {string | number} windowId
 * @param {string[]} sessionIds
 * @returns {Promise<{ok: boolean, reason?: string, failedSessionIds?: string[]}>} 渲染层的收敛结果；失败时调用方必须放弃写盘
 */
function requestRendererFlush(windowId, sessionIds) {
  const normalizedWindowId = normalizeWindowId(windowId)
  const win = getWindowById(normalizedWindowId)
  if (!normalizedWindowId || !isWindowAlive(win) || !win.webContents || win.webContents.isDestroyed?.()) {
    return Promise.resolve({ ok: false, reason: 'renderer-unavailable' })
  }

  flushRequestSequence += 1
  const requestId = `flush-${normalizedWindowId}-${flushRequestSequence}`
  const pendingMap = getPendingFlushRequestMap(normalizedWindowId, { create: true })

  return new Promise((resolve) => {
    pendingMap.set(requestId, resolve)
    sendUtil.send(win, {
      event: 'document.flush-request',
      data: {
        requestId,
        sessionIds: Array.isArray(sessionIds) ? sessionIds : [],
      },
    })
  })
}

/**
 * 渲染层 flush 完成后的回流入口。
 */
function handleFlushAck(windowId, data) {
  const normalizedWindowId = normalizeWindowId(windowId)
  const requestId = typeof data?.requestId === 'string' ? data.requestId : ''
  if (!normalizedWindowId || !requestId) {
    return false
  }

  const pendingMap = getPendingFlushRequestMap(normalizedWindowId)
  const resolve = pendingMap?.get(requestId) || null
  if (!resolve) {
    return false
  }

  pendingMap.delete(requestId)
  resolve({
    ok: data?.ok === true,
    reason: data?.ok === true ? 'flushed' : 'flush-failed',
    failedSessionIds: Array.isArray(data?.failedSessionIds) ? data.failedSessionIds : [],
  })
  return true
}

/**
 * 关窗口前把脏标签的当前正文收敛进主进程。
 *
 * 没有脏标签时直接放行，不产生任何额外 IPC。
 */
function flushDirtySessionsBeforeClose(windowId) {
  const normalizedWindowId = normalizeWindowId(windowId)
  if (!normalizedWindowId) {
    return Promise.resolve({ ok: false, reason: 'window-not-found' })
  }

  const existingPromise = closeFlushPromiseMap.get(normalizedWindowId)
  if (existingPromise) {
    return existingPromise
  }

  const { store } = ensureSessionRuntimeInitialized()
  const dirtySessionIds = (store.getSessionIdsByWindowId?.(normalizedWindowId) || [])
    .filter((sessionId) => {
      const session = store.getSession(sessionId)
      return session ? deriveDocumentSnapshot(session).dirty === true : false
    })

  if (dirtySessionIds.length === 0) {
    return Promise.resolve({ ok: true, reason: 'nothing-to-flush' })
  }

  const pendingPromise = requestRendererFlush(normalizedWindowId, dirtySessionIds)
    .finally(() => {
      if (closeFlushPromiseMap.get(normalizedWindowId) === pendingPromise) {
        closeFlushPromiseMap.delete(normalizedWindowId)
      }
    })
  closeFlushPromiseMap.set(normalizedWindowId, pendingPromise)
  return pendingPromise
}

function createExternalWatchController(windowId) {
  const resolveSessionId = sessionId => (typeof sessionId === 'string' && sessionId !== ''
    ? sessionId
    : (getSessionByWindowId(windowId)?.sessionId || null))
  return {
    start: (options = {}, sessionId) => startExternalWatch(windowId, resolveSessionId(sessionId), options),
    stop: sessionId => stopExternalWatch(windowId, resolveSessionId(sessionId)),
    getContext: sessionId => ({
      ...getExternalWatchContext(windowId, resolveSessionId(sessionId)),
      shouldRebindAfterSave: shouldRebindExternalWatchAfterSave(windowId, resolveSessionId(sessionId)),
    }),
    markInternalSave: (content, sessionId) => getExternalWatchBridge(windowId, resolveSessionId(sessionId))?.markInternalSave?.(content),
    settlePendingChange: (versionHash, sessionId) => getExternalWatchBridge(windowId, resolveSessionId(sessionId))?.settlePendingChange?.(versionHash),
    ignorePendingChange: sessionId => getExternalWatchBridge(windowId, resolveSessionId(sessionId))?.ignorePendingChange?.(),
  }
}

function createWindowMessageController(windowId) {
  return {
    publishWindowMessage: (data) => {
      if (isWindowAlive(getWindowById(windowId))) {
        return publishWindowMessage(windowId, data)
      }
      return null
    },
    publishSnapshotChanged: (snapshot) => {
      if (normalizeWindowId(windowId)) {
        return publishSnapshotChanged(windowId, snapshot)
      }
      return null
    },
  }
}

function buildEffectContextForWindow(windowId, { dispatchCommand }) {
  return {
    dispatchCommand,
    getSaveDialogTarget,
    getCopyDialogTarget,
    closeHostController: createCloseHostController(windowId),
    // 关闭确认态已经通过 snapshot.closePrompt 推送给 renderer，
    // 不再补发无消费者的 legacy `unsaved` 事件。
    showUnsavedPrompt: () => {},
    showSaveFailedMessage: (data) => {
      if (isWindowAlive(getWindowById(windowId))) {
        publishWindowMessage(windowId, data)
      }
    },
    externalWatchController: createExternalWatchController(windowId),
    tabHostController: createTabHostController(windowId),
    windowMessageController: createWindowMessageController(windowId),
    focusWindow: () => focusWindow(windowId),
  }
}

async function applyEffects(windowId, effects = []) {
  const { effectService } = ensureSessionRuntimeInitialized()
  const effectContext = buildEffectContextForWindow(windowId, {
    // 保留 sessionId：关闭链路会逐个保存后台标签，
    // 丢掉它会让 save.* 回流结算到活动会话上。
    dispatchCommand: (command, payload, options = {}) => dispatchCommand(windowId, command, payload, options),
  })

  for (const effect of effects) {
    await effectService.applyEffect({
      effect,
      ...effectContext,
    })
  }
}

function getPendingPromptVersion(windowId) {
  return getSessionByWindowId(windowId)?.externalRuntime?.pendingExternalChange?.version ?? null
}

async function executeExternalResolutionCommandWithDispatcher(windowId, command, payload = {}, dispatch) {
  const beforePendingVersion = getPendingPromptVersion(windowId)
  const result = await dispatch(command, payload)
  const afterPendingVersion = result?.session?.externalRuntime?.pendingExternalChange?.version ?? null
  const expectedVersion = payload?.version ?? beforePendingVersion
  const resolutionResult = result?.session?.externalRuntime?.lastResolutionResult
  const handledPending = beforePendingVersion != null
    && expectedVersion === beforePendingVersion
    && afterPendingVersion !== beforePendingVersion
  const isApplied = handledPending && resolutionResult === 'applied'
  const isIgnored = handledPending && resolutionResult === 'ignored'

  if (isApplied && getExternalWatchState(windowId)) {
    const settledVersionHash = result?.session?.diskSnapshot?.versionHash
      || getExternalWatchState(windowId)?.pendingChange?.versionHash
      || null
    getExternalWatchBridge(windowId)?.settlePendingChange?.(settledVersionHash)
  } else if (isIgnored && getExternalWatchState(windowId)) {
    getExternalWatchBridge(windowId)?.ignorePendingChange?.()
  }

  return {
    commandResult: result,
    handledPending,
    isApplied,
    isIgnored,
  }
}

async function handleLocalResourceLinkOpen(win, windowId, resourceUrl) {
  const normalizedWindowId = normalizeWindowId(windowId)
  const targetWin = getWindowById(normalizedWindowId)
  const openResult = await getDocumentSessionRuntime().executeUiCommand(
    normalizedWindowId,
    'document.resource.open-in-folder',
    resourceUrl,
  )
  if (openResult.ok !== true) {
    const messageKey = resourceFileUtil.getLocalResourceFailureMessageKey(openResult.reason)
    if (messageKey && targetWin) {
      publishWindowMessage(normalizedWindowId, {
        type: 'warning',
        content: messageKey,
      })
    }
    return openResult
  }

  if (openResult.opened !== true) {
    const messageKey = resourceFileUtil.getLocalResourceFailureMessageKey(openResult.reason)
    if (messageKey && targetWin) {
      publishWindowMessage(normalizedWindowId, {
        type: 'warning',
        content: messageKey,
      })
    }
  }

  return openResult
}

function shouldHoldWindowClose(effectList = []) {
  return effectList.some(effect => effect.type === 'hold-window-close'
    || effect.type === 'open-save-dialog'
    || effect.type === 'execute-save'
    || effect.type === 'show-unsaved-prompt')
}

function getCopySaveFailureMessage({ reason, error }) {
  const errorDetail = typeof error?.message === 'string' && error.message
    ? ` ${error.message}`
    : ''

  if (resolveLanguagePreference(configUtil.getConfig().language, app?.getLocale?.()) === 'en-US') {
    if (reason === 'same-path') {
      return 'Save as failed. The copy path must be different from current document.'
    }
    return `Save as failed.${errorDetail}`
  }

  if (reason === 'same-path') {
    return '另存为失败，副本路径不能与当前文档相同。'
  }
  return `另存为失败。${errorDetail}`
}

async function executeDocumentSaveCommandWithDispatcherDetailed(windowId, dispatch, options = {}) {
  const normalizedWindowId = normalizeWindowId(windowId)
  // 静默模式：这次保存是别的动作的副作用（例如切文件前先把改动落盘），
  // 用户并没有点保存，成功后不要弹「保存成功」——切一个文件弹一次属于噪音。
  const silent = options?.silent === true
  const session = getSessionByWindowId(normalizedWindowId)
  const hadDocumentPath = Boolean(session?.documentSource?.path)
  const saveInvokedDuringClose = session?.closeRuntime?.intent === 'close'

  // 手动首存必须先回到标准命令流：
  // document.save -> open-save-dialog -> dialog.save-target-selected。
  const saveCommandResult = await dispatch('document.save')
  const manualRequestId = saveCommandResult?.manualRequestId || null

  let requestCompletion = null
  if (manualRequestId) {
    // Ctrl+S 的返回值必须只绑定这次 manual request 自己，
    // 不能再因为“系统里后来又起了新的 auto-save”而被拖着继续等待。
    requestCompletion = await waitForManualSaveRequestCompletion(normalizedWindowId, manualRequestId)
  }

  let finalSession = requestCompletion?.session || getSessionByWindowId(normalizedWindowId)
  if (!manualRequestId && finalSession?.saveRuntime?.inFlightJobId) {
    // 兜底逻辑只给“旧运行态里还没 manualRequestId”的异常场景使用，
    // 正常路径必须走 request-id 精确等待。
    finalSession = await waitForSaveRuntimeToSettle(normalizedWindowId)
  }

  const completedRequest = requestCompletion?.completion || findCompletedManualRequest(finalSession, manualRequestId)
  const finalSnapshot = finalSession ? deriveDocumentSnapshot(finalSession) : null
  const saved = completedRequest
    ? Boolean(completedRequest.saved && completedRequest.documentPath)
    : manualRequestId
      ? false
      : Boolean(finalSession?.documentSource?.path && finalSnapshot?.saved)
  if (saved) {
    if (!saveInvokedDuringClose && !silent) {
      publishWindowMessage(normalizedWindowId, {
        type: 'success',
        content: 'message.saveSuccessfully',
      })
    }
    return {
      saved: true,
      reason: 'saved',
    }
  }

  // 只有“用户主动取消首存选路径”才应该提示取消保存；
  // 如果首存写盘失败，真实错误提示已经在 save.failed 链路里发出，
  // 这里再补 cancelSave 会把磁盘错误误导成用户取消。
  if (!hadDocumentPath && completedRequest?.status === 'cancelled') {
    publishWindowMessage(normalizedWindowId, {
      type: 'warning',
      content: 'message.cancelSave',
    })
    return {
      saved: false,
      reason: 'cancelled',
    }
  }

  return {
    saved: false,
    reason: 'failed',
  }
}

async function executeDocumentSaveCommandWithDispatcher(windowId, dispatch) {
  const result = await executeDocumentSaveCommandWithDispatcherDetailed(windowId, dispatch)
  return result.saved === true
}

async function executeDocumentCopySaveCommandWithDispatcher(windowId, dispatch) {
  const normalizedWindowId = normalizeWindowId(windowId)
  const result = await dispatch('document.save-copy')
  const finalSession = getSessionByWindowId(normalizedWindowId)
  const copySaveCompletion = consumeCopySaveRequestCompletion(finalSession, result?.copySaveRequestId)

  // compat facade 必须按“当前这一次 save-copy request 自己的 completion”来裁决提示。
  // 否则多个 save-copy 请求交错时，旧 job 的结果就会覆盖新请求，造成成功/失败串线。
  if (copySaveCompletion?.status === 'failed') {
    publishWindowMessage(normalizedWindowId, {
      type: copySaveCompletion.failureReason === 'same-path' ? 'warning' : 'error',
      content: getCopySaveFailureMessage({
        reason: copySaveCompletion.failureReason,
        error: copySaveCompletion.error,
      }),
    })
    return result
  }

  if (copySaveCompletion?.status === 'succeeded') {
    publishWindowMessage(normalizedWindowId, {
      type: 'success',
      content: 'message.saveAsSuccessfully',
    })
  } else if (copySaveCompletion?.status === 'cancelled') {
    publishWindowMessage(normalizedWindowId, {
      type: 'warning',
      content: 'message.cancelSaveAs',
    })
  }
  return result
}

function updateTempContentWithDispatcher(windowId, content, dispatch, options = {}) {
  const sessionId = typeof options?.sessionId === 'string' && options.sessionId !== ''
    ? options.sessionId
    : null
  if (!sessionId) {
    throw new Error('document.edit 必须显式给出 sessionId')
  }

  // 编辑更新直接进入统一命令流，
  // Electron 侧其他模块如需读取最新正文，必须回到 session getter，而不是继续依赖旧镜像字段。
  return dispatch('document.edit', {
    content,
    seq: Number.isFinite(options?.seq) ? options.seq : null,
  }, {
    sessionId,
  })
}

/**
 * 内部兼容入口：未显式指定会话时按窗口活动会话推进。
 *
 * IPC 链路必须走带 sessionId 的路径；这里只服务主进程内部（测试 / 旧别名）调用。
 */
function updateTempContent(windowId, content) {
  const activeSessionId = getSessionByWindowId(windowId)?.sessionId || null
  if (!activeSessionId) {
    return Promise.resolve(null)
  }

  return updateTempContentWithDispatcher(
    windowId,
    content,
    (command, payload, options = {}) => dispatchCommand(windowId, command, payload, options),
    {
      sessionId: activeSessionId,
    },
  )
}

function getSessionSnapshot(windowId) {
  const normalizedWindowId = normalizeWindowId(windowId)
  if (!normalizedWindowId) {
    return null
  }
  const { windowBridge } = ensureSessionRuntimeInitialized()
  return windowBridge.getSessionSnapshot(normalizedWindowId)
}

function createEmptyDocumentContext() {
  return {
    path: null,
    exists: false,
    content: '',
    saved: false,
    fileName: 'Untitled',
  }
}

function getDocumentContext(windowId) {
  const normalizedWindowId = normalizeWindowId(windowId)
  if (!normalizedWindowId || !getWindowById(normalizedWindowId)) {
    return createEmptyDocumentContext()
  }

  const session = getSessionByWindowId(normalizedWindowId)
  const snapshot = session ? deriveDocumentSnapshot(session) : null

  return {
    // 统一把“当前窗口文档真相”收口成只读上下文，供仍在 Electron 侧运行的外围模块读取。
    // 这里不再保留 winInfo 镜像回退，避免外围模块继续依赖多套状态来源。
    path: session?.documentSource?.path || null,
    exists: snapshot?.exists ?? Boolean(session?.documentSource?.exists),
    content: snapshot?.content ?? session?.editorSnapshot?.content ?? '',
    saved: snapshot?.saved === true,
    fileName: snapshot?.fileName || 'Untitled',
  }
}

function createRuntimeDispatchAdapter(windowId, runtime) {
  return (command, payload, options = {}) => runtime.dispatch(windowId, command, payload, {
    publishSnapshotChanged: options.publishSnapshotChanged || 'always',
    // 多标签之后，命令也可以定向到指定会话（例如后台标签的正文同步）。
    // 不传时保持旧语义：落到窗口当前活动会话。
    sessionId: options.sessionId || null,
  })
}

async function waitForSaveRuntimeToSettle(windowId, {
  timeoutMs = 10000,
  pollIntervalMs = 10,
} = {}) {
  const deadline = Date.now() + timeoutMs

  while (Date.now() <= deadline) {
    const session = getSessionByWindowId(windowId)
    const saveRuntime = session?.saveRuntime || {}
    const saveStillRunning = Boolean(saveRuntime.inFlightJobId)
      || saveRuntime.status === 'queued'
      || saveRuntime.status === 'running'

    if (!saveStillRunning) {
      return session
    }

    await new Promise(resolve => setTimeout(resolve, pollIntervalMs))
  }

  return getSessionByWindowId(windowId)
}

function findCompletedManualRequest(session, requestId) {
  if (!requestId) {
    return null
  }

  const completedRequests = session?.saveRuntime?.completedManualRequests
  if (!Array.isArray(completedRequests)) {
    return null
  }

  return completedRequests.find(request => request?.requestId === requestId) || null
}

function consumeCopySaveRequestCompletion(session, requestId) {
  if (!session || !requestId) {
    return null
  }

  const { saveCoordinator } = ensureSessionRuntimeInitialized()
  return saveCoordinator.consumeCopySaveCompletion(session, {
    requestId,
  })
}

async function waitForManualSaveRequestCompletion(windowId, requestId, {
  timeoutMs = null,
  pollIntervalMs = 10,
} = {}) {
  const deadline = Number.isFinite(timeoutMs) ? (Date.now() + timeoutMs) : null

  while (true) {
    if (deadline != null && Date.now() > deadline) {
      break
    }

    const session = getSessionByWindowId(windowId)
    if (!session) {
      const cachedCompletion = findCompletedManualRequest({
        saveRuntime: {
          completedManualRequests: getClosedManualRequestCompletions(windowId),
        },
      }, requestId)
      return {
        session: null,
        completion: cachedCompletion,
      }
    }

    const completion = findCompletedManualRequest(session, requestId)
    if (completion) {
      return {
        session,
        completion,
      }
    }

    await new Promise(resolve => setTimeout(resolve, pollIntervalMs))
  }

  return {
    session: getSessionByWindowId(windowId),
    completion: null,
  }
}

/**
 * 窗口大小/位置的记忆（存在 `data/window-state.json`，见 data/windowState.js 里的取舍说明）。
 *
 * 只让本进程的**第一个窗口**套用上次的矩形：之后新建的窗口继续按系统默认层叠摆放，
 * 否则每个新窗口都会精确叠在同一个位置上。
 */
const WINDOW_STATE_SAVE_DELAY_MS = 400
let hasAppliedRestoredWindowBounds = false

function measureOverlap(bounds, workArea) {
  const overlapWidth = Math.min(bounds.x + bounds.width, workArea.x + workArea.width) - Math.max(bounds.x, workArea.x)
  const overlapHeight = Math.min(bounds.y + bounds.height, workArea.y + workArea.height) - Math.max(bounds.y, workArea.y)
  return { overlapWidth, overlapHeight }
}

/**
 * 与 main.js 的 ensureWindowOnScreen 用同一套判据：至少 100×60 落在某块屏幕的工作区内。
 * 判不过说明上次是在已经拔掉的显示器上用的，不能恢复。
 */
function isBoundsVisibleOnAnyDisplay(bounds, displayList) {
  return displayList.some((display) => {
    const { overlapWidth, overlapHeight } = measureOverlap(bounds, display.workArea)
    return overlapWidth >= 100 && overlapHeight >= 60
  })
}

/**
 * 返回可用的恢复矩形；没有存档 / 存档不在任何屏幕内 / 非本进程首个窗口时返回 null。
 */
function resolveRestoredWindowBounds() {
  if (hasAppliedRestoredWindowBounds) {
    return null
  }

  const savedState = windowStateStore.get()
  if (!savedState) {
    return null
  }

  const displayList = typeof screen.getAllDisplays === 'function' ? screen.getAllDisplays() : []
  if (displayList.length === 0 || !isBoundsVisibleOnAnyDisplay(savedState, displayList)) {
    return null
  }

  // 尺寸可能比当前屏幕更大（换过更小的显示器）：先收缩到工作区内，再把位置拉回来。
  const targetDisplay = displayList.find((display) => {
    const { overlapWidth, overlapHeight } = measureOverlap(savedState, display.workArea)
    return overlapWidth >= 100 && overlapHeight >= 60
  }) || displayList[0]
  const { workArea } = targetDisplay
  const width = Math.min(savedState.width, workArea.width)
  const height = Math.min(savedState.height, workArea.height)

  return {
    x: Math.min(Math.max(savedState.x, workArea.x), workArea.x + workArea.width - width),
    y: Math.min(Math.max(savedState.y, workArea.y), workArea.y + workArea.height - height),
    width,
    height,
    isMaximized: savedState.isMaximized === true,
  }
}

function captureWindowStateSnapshot(win) {
  if (!win || (typeof win.isDestroyed === 'function' && win.isDestroyed())) {
    return null
  }
  // 全屏时不覆盖记忆：全屏矩形跟着显示器走，记下来没有意义。
  if (typeof win.isFullScreen === 'function' && win.isFullScreen()) {
    return null
  }
  // getNormalBounds：最大化状态下也能拿到「还原后」的矩形。
  let targetBounds = null
  if (typeof win.getNormalBounds === 'function') {
    targetBounds = win.getNormalBounds()
  }
  else if (typeof win.getBounds === 'function') {
    targetBounds = win.getBounds()
  }
  if (!targetBounds) {
    return null
  }
  return {
    x: targetBounds.x,
    y: targetBounds.y,
    width: targetBounds.width,
    height: targetBounds.height,
    isMaximized: typeof win.isMaximized === 'function' ? win.isMaximized() : false,
  }
}

/**
 * 挂上窗口大小/位置的自动记忆：拖动/缩放/最大化走防抖异步写，关窗时同步写。
 */
function attachWindowStatePersistence(win) {
  let saveTimer = null
  const scheduleSave = () => {
    if (saveTimer) {
      clearTimeout(saveTimer)
    }
    saveTimer = setTimeout(() => {
      saveTimer = null
      const snapshot = captureWindowStateSnapshot(win)
      if (snapshot) {
        windowStateStore.save(snapshot)
      }
    }, WINDOW_STATE_SAVE_DELAY_MS)
  }

  win.on('resize', scheduleSave)
  win.on('move', scheduleSave)
  win.on('maximize', scheduleSave)
  win.on('unmaximize', scheduleSave)
  // 最后一个窗口关闭后进程会立刻退出，异步写会被截断，这里必须同步落盘。
  win.on('close', () => {
    if (saveTimer) {
      clearTimeout(saveTimer)
      saveTimer = null
    }
    const snapshot = captureWindowStateSnapshot(win)
    if (snapshot) {
      windowStateStore.saveSync(snapshot)
    }
  })
}

/**
 * 在窗口被拖动 / 缩放 / 最大化还原 / 切换焦点后重新应用原生外框属性。
 *
 * DWM 的圆角偏好与边框颜色本应跟 HWND 走，但实测在跨屏拖动、最大化还原、
 * 激活状态切换之后观感会漂移（表现为「拖动后某几条边的青色边框没了」）。
 * 这里统一在状态变化后节流重设一次，代价极低、状态幂等。
 *
 * @param {import('electron').BrowserWindow} win 目标窗口
 */
function attachNativeFrameRefresh(win) {
  let refreshTimer = null
  const scheduleRefresh = () => {
    if (refreshTimer) {
      clearTimeout(refreshTimer)
    }
    refreshTimer = setTimeout(() => {
      refreshTimer = null
      if (!win.isDestroyed?.()) {
        applyNativeFrameAppearance(win)
      }
    }, 120)
  }

  win.on('move', scheduleRefresh)
  win.on('resize', scheduleRefresh)
  win.on('restore', scheduleRefresh)
  win.on('maximize', scheduleRefresh)
  win.on('unmaximize', scheduleRefresh)
  win.on('focus', scheduleRefresh)
  win.on('blur', scheduleRefresh)
  win.on('close', () => {
    if (refreshTimer) {
      clearTimeout(refreshTimer)
      refreshTimer = null
    }
  })
}

async function createNew(filePath, isRecent = false, options = {}) {
  // 未显式初始化 runtime 时必须在这里直接失败，不能在内部自举。
  ensureSessionRuntimeInitialized()
  const windowRegistry = getWindowRegistry()
  // 迁移场景：窗口壳建好后不创建新会话，而是把调用方给的会话绑到新窗口。
  const migrateSession = options.migrateSession || null
  const normalizedFilePath = resolveDocumentOpenPath(filePath)
  const exists = Boolean(normalizedFilePath && await fs.pathExists(normalizedFilePath))
  // 迁移场景必须跳过“已打开文档”检查：
  // 那个检查会把焦点拉回源窗口的标签，形成自指循环。
  if (!migrateSession && exists) {
    // 复用统一的“已打开文档”判定：命中就聚焦窗口 + 激活标签，不再新建窗口。
    const existingTab = await focusOpenDocumentTab(normalizedFilePath)
    if (existingTab) {
      await refreshRecentOrderAfterOpen(normalizedFilePath)
      return existingTab.windowId
    }
  }

  let content = ''
  // 迁移场景不读盘：正文以 session.editorSnapshot 为准，
  // 用磁盘内容覆盖会把用户未保存的修改抹掉。
  if (!migrateSession && exists) {
    try {
      content = await fs.readFile(normalizedFilePath, 'utf-8')
    } catch {
      return createOpenTargetReadFailedResult(normalizedFilePath)
    }
  }

  const id = commonUtil.createId()
  const workAreaSize = screen.getPrimaryDisplay().workAreaSize
  const defaultWindowWidth = Math.round(workAreaSize.width / 4 * 3)
  const defaultWindowHeight = Math.round(workAreaSize.height / 4 * 3)
  // 首个窗口尝试套用上次的大小/位置；恢复不了就退回「主屏工作区 3/4」的默认尺寸。
  const restoredWindowBounds = resolveRestoredWindowBounds()
  if (restoredWindowBounds) {
    hasAppliedRestoredWindowBounds = true
  }
  const globalTheme = configUtil.getConfig()?.theme?.global === 'dark' ? 'dark' : 'light'
  const win = new BrowserWindow({
    /**
     * 不用 `frame: false`，改用 `titleBarStyle: 'hidden'`。
     *
     * 两者视觉上都看不到系统标题栏，但窗口样式完全不同：
     * · `frame: false` 会去掉 `WS_CAPTION`，同时让 Electron 带上
     *   `WS_EX_NOREDIRECTIONBITMAP` —— DWM 拿不到窗口快照，
     *   最小化/恢/最大化的过渡动画全部失效，点任务栏是「跳」出来的；
     * · `titleBarStyle: 'hidden'` 保留窗口框架（`WS_CAPTION` 等），
     *   只是把标题栏渲染成透明 —— 动画、Aero Snap、阴影都跟系统窗口一致。
     *
     * 参考 electron/electron#751：无边框窗口要动画必须带
     * WS_POPUP | WS_THICKFRAME | WS_MINIMIZEBOX | WS_MAXIMIZEBOX | WS_CAPTION。
     */
    frame: true,
    titleBarStyle: 'hidden',
    /**
     * 关掉 `WS_THICKFRAME`：`frame: true` 会把系统的可调边框带回来，实测内容区比
     * 窗口外框小 14×8px（左右各 7px、上下各 4px），渲染层画在内容区里的青色边框
     * 就贴不到窗口上沿（表现为「只有最大化时上边框才看得见」）。
     *
     * 但 Electron 关掉 thickFrame 时会把 `WS_CAPTION` 一起去掉（窗口退化成 WS_POPUP），
     * 系统动画随之消失。所以下面创建完窗口再手工把 CAPTION 补回去 —— 只加 CAPTION、
     * 不加 THICKFRAME，两条要求同时满足。
     */
    thickFrame: false,

    icon: WINDOW_ICON_PATH,
    title: 'mdreader',
    // 先隐藏窗口，待首帧渲染完成（ready-to-show）后再显示，避免暗色主题下启动时暴露页面加载期间的白色帧
    show: false,
    // 圆角窗口：窗口本身必须透明，圆角由渲染层的 CSS 裁出来。
    // Windows 原生 frame:false 窗口是直角，系统只提供很小的圆角，无法满足「更圆润」的观感。
    //
    // ⚠️ 已知取舍：透明窗口在 Windows 上走分层窗口路径，DWM 拿不到窗口快照，
    // 任务栏最小化/恢复与双击最大化的过渡动画因此缺失。曾尝试改成 transparent:false +
    // roundedCorners:true 让动画恢复，实测 `WS_EX_NOREDIRECTIONBITMAP` 依旧存在（标志没消掉、
    // 动画并未恢复），反而破坏了双击最大化与边框观感，已回退。
    transparent: false,
    // 关掉系统自带的圆角处理，避免和 CSS 圆角叠加出双层弧
    roundedCorners: true,
    backgroundColor: '#100e17',
    maximizable: true,
    resizable: true,
    // 有记忆就还原上次的矩形，否则用默认尺寸（不给 x/y，交给系统层叠摆放）。
    ...(restoredWindowBounds
      ? {
          x: restoredWindowBounds.x,
          y: restoredWindowBounds.y,
          width: restoredWindowBounds.width,
          height: restoredWindowBounds.height,
        }
      : {
          width: defaultWindowWidth,
          height: defaultWindowHeight,
        }),
    minWidth: 800,
    minHeight: 600,
    webPreferences: {
      webSecurity: true,
      preload: path.resolve(__dirname, '../../preload.js'),
      additionalArguments: [`--wj-initial-theme=${globalTheme}`],
    },
  })

  /**
   * 补回 `WS_CAPTION`（见 thickFrame 处的说明）。
   *
   * 必须在这一刻做：HWND 已经建好、窗口还没显示（show: false），
   * 此时改样式位不会让用户看到窗口跳一下。失败也只是降级（动画缺失），
   * 不会影响窗口本身。
   */
  ensureWindowCaptionStyle(win)

  /**
   * 让系统按 8px 裁圆角（Windows 11），同时去掉 DWM 自绘的那条 1px 边框。
   *
   * 窗口没有 `WS_THICKFRAME`，系统默认不给圆角，轮廓是直角；
   * 渲染层只在内容区画了一圈 8px 圆角边框，四角外面就会露出方形窗口底色，
   * 看起来像「圆角边框压在直角上」。这里补上 `DWMWA_WINDOW_CORNER_PREFERENCE`。
   *
   * 只设圆角还不够：DWM 会在窗口最外沿画一条 1px 边框，颜色随窗口激活状态变化，
   * 正好压在渲染层青色边框那 1~2px 上 —— 拖动窗口 / 失焦后它变成浅灰把青边盖住，
   * 用户反馈的「拖动后某些边的青色边框消失」就是这么来的。
   * `DWMWA_BORDER_COLOR = DWMWA_COLOR_NONE` 关掉这条系统边框，观感就不会再漂移。
   *
   * 同样放在 show 之前，避免用户看到窗口形状跳变；失败只降级（角保持直角）。
   */
  applyNativeFrameAppearance(win)

  /**
   * 把恢复目标挂到窗口上，交给 main.js 在 `show()` 之后精确落位。
   *
   * 为什么不在创建时直接 setBounds：窗口显示之前，坐标语义会被「创建后补回的
   * WS_CAPTION」再吃掉一次（实测 state 写 1590×1275 @ 380,15，起出来是
   * 1590×1275 @ 372,7，位置和尺寸都差一截），怎么换算都对不上；只有窗口真正
   * show 之后，setBounds 的 x / y 才写多少得多少。
   *
   * 注意：height 在那之后仍有「写 N 得 N+1」的偏移，调用方要自己减 1。
   */
  if (restoredWindowBounds) {
    win.__restoredWindowBounds = restoredWindowBounds
  }

  // 窗口被拖动/缩放/最大化/切焦点后，重新应用一次外框属性，防止状态切换把观感弄丢。
  attachNativeFrameRefresh(win)

  // 记忆窗口大小/位置：内部会在 resize/move/maximize 上防抖保存，关窗时同步落盘。
  attachWindowStatePersistence(win)

  let session = null

  try {
    windowRegistry.registerWindow({
      windowId: id,
      win,
    })

    hostStateStore.registerWindowState({
      windowId: id,
      state: {
        win,
        externalWatchMap: new Map(),
        externalWatchBridgeMap: new Map(),
        allowImmediateClose: false,
        forceClose: false,
        lastClosedManualRequestCompletions: [],
      },
    })

    // 启动恢复的跳过列表在开窗时就写入窗口状态：
    // 渲染层挂载后主动消费一次即可，不需要任何推送。
    setStartupSkippedPathList(id, options.startupSkippedPathList)

    if (migrateSession) {
      // 迁移：会话对象已经存在于 store，只把归属窗口换成新窗口。
      // 不能走 registerSessionForWindow，那会再 createSession 一次并覆盖现有状态。
      session = migrateSession
      bindSessionForWindow(id, session)
    } else {
      session = createInitialSession({
        sessionId: commonUtil.createId(),
        filePath: normalizedFilePath,
        exists,
        content,
        isRecent,
      })
      registerSessionForWindow(id, session)
    }

    win.once('ready-to-show', () => {
      // 上次关窗时是最大化：先最大化再显示，避免用户看到「先小窗再弹满」的一跳。
      if (restoredWindowBounds?.isMaximized === true) {
        win.maximize()
      }
      win.show()
      /**
       * 显示之后再按保存的目标矩形精确落位一次。
       *
       * 必须晚于「窗口真正显示」：创建时给的位置会被创建后补回的 WS_CAPTION 再吃掉一截
       * （实测 state 写 1590×1275 @ 380,15，起出来是 1590×1275 @ 380,11），而且
       * 在 ready-to-show 里紧接着 show() 调用 setBounds 也一样会被吃掉 ——
       * show() 只是发出请求，此刻窗口还没上屏。等 show 事件到了再写，坐标才准。
       *
       * 另外这套窗口 `setBounds` 的 height 写 N 会得 N+1（非 100% 缩放时），
       * 所以要写 N-1，否则每启动一次就长高 1px。
       * 退出时存的是落位后的真实值，所以这条闭环不会累积。
       */
      const restoredTarget = win.__restoredWindowBounds
      if (restoredTarget && restoredTarget.isMaximized !== true) {
        // 用 ready-to-show 里的定时器而不是 `once('show')` 事件：这个窗口是
        // `show: false` + 之后主动 show()，实测 show 事件不可靠（回调根本没跑，
        // 位置就一直停在创建时被吃掉的 380,11）。
        setTimeout(() => {
          if (win.isDestroyed?.() === true) {
            return
          }
          // 只钉位置，尺寸沿用「创建 + show」这一轮已经生效的值。
          //
          // 1.0.7 曾在这里把 width / height 也一并重写：实测在 150% 缩放环境下，
          // 客户区宽度会被从 854 拉到 950 —— 而此时页面早已渲染完成，渲染层的
          // 布局基准（HomeView 的 hostContainerWidth）还停在旧宽度，整排权重
          // 随之偏大 11%（配置 186 的文件栏渲染成 207），窗口越宽偏差越明显。
          // 尺寸本来就是创建时按同一份 restoredTarget 设好的，这里再写一遍只会
          // 制造「渲染完成后又变一次尺寸」的第二次变化。
          const liveBounds = win.getBounds()
          win.setBounds({
            x: Math.round(restoredTarget.x),
            y: Math.round(restoredTarget.y),
            width: liveBounds.width,
            height: liveBounds.height,
          }, false)
        }, 400)
      }
    })
    win.on('unmaximize', () => {
      publishWindowSizeChanged(win, false)
    })
    win.on('maximize', () => {
      publishWindowSizeChanged(win, true)
    })
    win.on('enter-full-screen', () => {
      publishFullScreenChanged(win, true)
    })
    win.on('leave-full-screen', () => {
      publishFullScreenChanged(win, false)
    })
    win.on('always-on-top-changed', (event, isAlwaysOnTop) => {
      publishAlwaysOnTopChanged(win, isAlwaysOnTop)
    })
    win.webContents.on('did-finish-load', () => {
      publishHostWindowState(win)
    })
    win.webContents.setWindowOpenHandler((details) => {
      const url = details.url
      if (url.match('^http')) {
        shell.openExternal(url).then(() => {})
      } else if (url.match('^wj://')) {
        handleLocalResourceLinkOpen(win, id, url).then(() => {}).catch(() => {})
      }
      return { action: 'deny' }
    })

    win.on('close', (e) => {
      const currentWindowId = findRegisteredWindowIdByWin(win)
      if (!currentWindowId) {
        return
      }

      if (isAllowImmediateClose(currentWindowId)) {
        setAllowImmediateClose(currentWindowId, false)
        finalizeWindowClose(currentWindowId)
        return
      }

      // 窗口关闭后不可能再有 ack 回来，必须把挂起的 flush 请求放掉，
      // 否则持有它的 Promise 会永远悬着。
      settlePendingFlushRequests(currentWindowId, { ok: false, reason: 'window-closing' })

      const command = isForceCloseRequested(currentWindowId)
        ? 'document.confirm-force-close'
        : 'document.request-close'
      const runtime = getDocumentSessionRuntime()
      const handleCloseCommandResult = (result) => {
        const effectList = Array.isArray(result?.effects) ? result.effects : []

        if (isForceCloseRequested(currentWindowId)
          && effectList.length === 1
          && effectList[0]?.type === 'close-window') {
          finalizeWindowClose(currentWindowId)
          return
        }

        if (shouldHoldWindowClose(effectList)) {
          applyEffects(currentWindowId, effectList).then(() => {}).catch(() => {})
          return
        }

        if (effectList.length > 0) {
          applyEffects(currentWindowId, effectList).then(() => {}).catch(() => {})
          return
        }

        continueWindowClose(currentWindowId).then(() => {}).catch(() => {})
      }

      if (!isForceCloseRequested(currentWindowId)) {
        e.preventDefault()
      }

      // 必须先把脏标签的当前正文收敛上来，再进入保存裁决：
      // 不收敛就会拿 session 里的旧正文写盘，甚至把“已等于磁盘内容”误判成不需保存。
      const dispatchCloseCommand = (flushResult) => {
        const payload = flushResult?.ok === true ? null : { flushFailed: true }
        const closeCommandResult = runtime.executeUiCommand(currentWindowId, command, payload)
        if (closeCommandResult && typeof closeCommandResult.then === 'function') {
          closeCommandResult
            .then(handleCloseCommandResult)
            .catch(() => {})
        } else {
          handleCloseCommandResult(closeCommandResult)
        }
      }

      if (isForceCloseRequested(currentWindowId)) {
        dispatchCloseCommand({ ok: true })
        return
      }

      flushDirtySessionsBeforeClose(currentWindowId)
        .then(dispatchCloseCommand)
        .catch(() => dispatchCloseCommand({ ok: false }))

      return false
    })

    // 渲染层不再可能回应时，必须主动释放关窗前的 flush 等待。
    // 用的是“进程/页面已经没了”的事实通知，不是超时策略。
    const releaseFlushWaiters = (reason) => {
      const currentWindowId = findRegisteredWindowIdByWin(win)
      if (currentWindowId) {
        settlePendingFlushRequests(currentWindowId, { ok: false, reason })
      }
    }
    win.webContents.on('render-process-gone', () => releaseFlushWaiters('render-process-gone'))
    win.webContents.on('destroyed', () => releaseFlushWaiters('webcontents-destroyed'))
    win.on('unresponsive', () => releaseFlushWaiters('renderer-unresponsive'))

    win.on('blur', () => {
      const currentWindowId = findRegisteredWindowIdByWin(win)
      dispatchCommand(currentWindowId, 'window.blur').then(() => {}).catch(() => {})
    })

    // 系统级打开（双击文件 / 第二实例）没有发起窗口，
    // 只能靠“最近获得焦点的窗口”决定新标签开在哪里。
    win.on('focus', () => {
      setLastActiveEditorWindowId(findRegisteredWindowIdByWin(win))
    })

    // 迁移场景的会话可能没有磁盘文件（草稿 / recent-missing），
    // 是否启动监听由会话自己的路径状态决定，而不是源文件是否存在。
    if (exists || migrateSession?.documentSource?.path) {
      startExternalWatch(id, session?.sessionId)
    }

    try {
      // 上次关窗时是最大化，必须在页面加载前就最大化。
      //
      // 否则启动遮罩会按「还原尺寸」排版（例如 1160px），页面加载完才
      // 在 ready-to-show 里放大到全屏；首帧就会出现「遮罩只占左边、
      // 右边是空底色」的裂屏，logo 也停在旧宽度的中心，而不是屏幕中心。
      if (restoredWindowBounds?.isMaximized === true) {
        win.maximize()
      }
      await loadWindowShellContent(win)
    } catch {
      const shouldNotifyUser = isWindowAlive(win)
      rollbackCreatedWindow({
        windowId: id,
        session,
        win,
        // 迁移场景绝不能销毁会话：那是用户正在编辑的文档。
        preserveSession: Boolean(migrateSession),
      })
      if (shouldNotifyUser) {
        showWindowShellLoadFailureDialog(normalizedFilePath)
      }
      return createWindowShellLoadFailedResult(normalizedFilePath)
    }

    // 迁移场景不做磁盘对账：会话正文是用户视角的真相，
    // 用磁盘重新校准会把未保存修改丢掉。
    if (!migrateSession && exists) {
      await reconcileOpenedDocumentAgainstDisk(id, normalizedFilePath)
    }

    if (exists) {
      await refreshRecentOrderAfterOpen(normalizedFilePath)
    }

    return id
  } catch (error) {
    rollbackCreatedWindow({
      windowId: id,
      session,
      win,
      // 迁移场景绝不能销毁会话：那是用户正在编辑的文档。
      preserveSession: Boolean(migrateSession),
    })
    throw error
  }
}

Object.assign(windowLifecycleService, {
  deleteEditorWin,
  createNew,
  createDraftTab,
  openDocumentTabInWindow,
  persistCurrentTabGroup,
  restoreTabGroup,
  restoreTabGroups,
  configure: configureWindowLifecycleService,
  getDocumentSessionRuntimeHostDeps,
  getWindowById,
  getWindowIdByWin,
  getWindowIdByWebContentsId,
  getParentWindowIdByWebContentsId,
  listWindows,
  publishWindowMessage,
  handleFlushAck,
  publishHostWindowStateByWindowId,
  getDocumentContext,
  getSessionSnapshot,
  consumeStartupSkippedPathList,
  handleLocalResourceLinkOpen,
  updateTempContent,
  startExternalWatch,
  stopExternalWatch,
  requestForceClose,
})

export default windowLifecycleService
