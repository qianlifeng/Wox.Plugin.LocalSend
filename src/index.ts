import { actionIcons } from "./actionIcons"
import { ActionContext, Context, Plugin, PluginInitParams, PublicAPI, Query, RestoreQueryResultRequest, Result, ResultAction } from "@wox-launcher/wox-plugin"
import { findDevices, LocalSendDevice, startDiscovery } from "./discovery"
import { startReceiver } from "./receiver"
import { ReceiveHistory } from "./history"
import { spawn } from "child_process"
import * as os from "os"
import { configureSender, sendFiles, sendText } from "./transfer"
import { ResultRow, VisibleResults } from "./results"
import * as fs from "fs"
import * as path from "path"
import * as util from "util"

let api: PublicAPI
// The packaged SDK predates Wox 2.5.0; the runtime supplies this API.
type ToastAPI = PublicAPI & {
  ShowToastMsg(ctx: Context, option: { Message: string; Title?: string; Action?: { Name: string; Action(ctx: Context): Promise<void> } }): Promise<{ Success: boolean; ErrMsg: string }>
}
let cachedDevices: LocalSendDevice[] = []
let hasScanned = false
let currentScan: Promise<void> | undefined
let visible: VisibleResults | undefined
let latestQuery: Query | undefined
let receiveHistory: ReceiveHistory | undefined
const receiveDirectory = path.join(os.homedir(), "Downloads", "LocalSend")
const SCAN_INTERVAL_MS = 60_000
const QUERY_SCAN_INTERVAL_MS = 15_000
const DEVICE_TTL_MS = 2 * 60_000
const HANDOFF_FILE_PATH_KEY = "localsend.filePath"
const HANDOFF_TEXT_KEY = "localsend.text"
type SendPayload = string | string[]
const IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp", ".tif", ".tiff", ".heic", ".heif", ".avif", ".svg"])
const COPYABLE_IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp", ".tif", ".tiff"])
const VIDEO_EXTENSIONS = new Set([".mp4", ".mov", ".m4v", ".avi", ".mkv", ".webm", ".mpeg", ".mpg"])
const AUDIO_EXTENSIONS = new Set([".mp3", ".m4a", ".aac", ".wav", ".flac", ".ogg", ".opus"])
const SUCCESS_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><circle cx="10" cy="10" r="9" fill="#027A48"/><path d="M5.5 10l3 3 6-6" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>'
const COPY_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="var(--wox-theme-icon-color)" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/></svg>'
const observedDevices = new Map<string, { device: LocalSendDevice; lastSeen: number }>()
let lastScanStartedAt = 0
let scanTimer: NodeJS.Timeout | undefined
let stopped = false

function mergeDevices(devices: LocalSendDevice[], expire: boolean): void {
  const now = Date.now()
  for (const device of devices) {
    const fingerprint = /^[a-f0-9]{64}$/i.test(device.fingerprint) ? device.fingerprint.toUpperCase() : device.fingerprint
    const key = fingerprint || device.ip
    observedDevices.set(key, {
      device: {
        alias: device.alias,
        version: device.version || "2.0",
        deviceModel: device.deviceModel || null,
        deviceType: device.deviceType || null,
        fingerprint,
        port: device.port,
        protocol: device.protocol,
        ip: device.ip,
        download: device.download === true
      },
      lastSeen: now
    })
  }
  if (expire) {
    for (const [key, entry] of Array.from(observedDevices.entries())) {
      if (now - entry.lastSeen >= DEVICE_TTL_MS) observedDevices.delete(key)
    }
  }
  cachedDevices = Array.from(observedDevices.values(), entry => entry.device).sort((a, b) => a.alias.localeCompare(b.alias) || a.ip.localeCompare(b.ip))
}

function observeDevice(device: LocalSendDevice): void {
  if (stopped) return
  mergeDevices([device], false)
  if (visible?.kind === "devices") void visible.sync()
}

function refreshDevices(ctx: Context, httpFallback: boolean = true): Promise<void> {
  if (currentScan) return currentScan
  lastScanStartedAt = Date.now()
  currentScan = (async () => {
    try {
      const devices = await findDevices(ctx, 3000, api, { httpFallback })
      if (stopped) return
      mergeDevices(devices, true)
    } catch (error) {
      if (!stopped) await api.Log(ctx, "Error", `Device discovery failed: ${error}`)
    } finally {
      hasScanned = true
      currentScan = undefined
    }
    if (!stopped && visible?.kind === "devices") await visible.sync()
  })()
  return currentScan
}

function startBackgroundDiscovery(ctx: Context): void {
  const scan = async () => {
    // Periodic idle refreshes rely on multicast (with automatic HTTP fallback in discovery.ts if
    // multicast failed to bind) once initial discovery finishes and no device picker is open.
    const httpFallback = !hasScanned || visible?.kind === "devices"
    await refreshDevices(ctx, httpFallback)
    if (!stopped) scanTimer = setTimeout(scan, SCAN_INTERVAL_MS).unref()
  }
  void scan()
}

// Expand directories to their files recursively
function expandDirectories(paths: string[]): string[] {
  const result: string[] = []

  for (const p of paths) {
    try {
      const stat = fs.statSync(p)
      if (stat.isDirectory()) {
        // Recursively get all files in directory
        const entries = fs.readdirSync(p)
        for (const entry of entries) {
          const fullPath = path.join(p, entry)
          const expanded = expandDirectories([fullPath])
          result.push(...expanded)
        }
      } else if (stat.isFile()) {
        result.push(p)
      }
    } catch {
      // Skip files that can't be accessed
    }
  }

  return result
}

const createSendAction = (targetDevice: LocalSendDevice, payload: SendPayload, resultId: string) => {
  const totalCount = typeof payload === "string" ? 1 : payload.length
  const unitKey = typeof payload === "string" ? "message_unit" : "files_unit"
  return async (actionCtx: Context, actionContext?: ActionContext) => {
    const activeResultId = actionContext?.ResultId || resultId
    const deviceList = visible
    deviceList?.pauseForTransfer(activeResultId)
    await api.Log(actionCtx, "Info", `Sending ${totalCount} item(s) to ${targetDevice.alias}...`)

    // Helper to update UI
    const updateProgress = async (idx: number, total: number, currentFile: string) => {
      await api.Log(actionCtx, "Info", `Sending ${idx + 1}/${total}: ${currentFile}`)
      await api.Log(actionCtx, "Debug", `Trying to update result with id: ${activeResultId}`)
      try {
        const result = await api.GetUpdatableResult(actionCtx, activeResultId)
        if (result) {
          if (idx < total) {
            const sendingTpl = await api.GetTranslation(actionCtx, "sending")
            const targetTpl = await api.GetTranslation(actionCtx, "target")
            result.Tails = []
            result.Title = util.format(sendingTpl, idx + 1, total, currentFile)
            result.SubTitle = util.format(targetTpl, targetDevice.alias)
          } else {
            const sentSuccessTpl = await api.GetTranslation(actionCtx, "sent_success")
            const unit = await api.GetTranslation(actionCtx, unitKey)
            const targetTpl = await api.GetTranslation(actionCtx, "target")
            result.Tails = [
              {
                Type: "image",
                Image: { ImageType: "svg", ImageData: SUCCESS_ICON },
                ImageWidth: 20,
                ImageHeight: 20,
                Tooltip: await api.GetTranslation(actionCtx, "send_complete")
              }
            ]
            result.Title = util.format(sentSuccessTpl, total, unit)
            result.SubTitle = util.format(targetTpl, targetDevice.alias)
          }
          await api.UpdateResult(actionCtx, result)
        } else {
          await api.Log(actionCtx, "Error", "Failed to update result: Result not found")
        }
      } catch (error) {
        await api.Log(actionCtx, "Error", "Failed to update result: " + error)
      }
    }

    try {
      await updateProgress(0, totalCount, "i18n:preparing")

      const reportError = async (error: Error, fileName: string) => {
        const errorMsg = error.message
        try {
          const result = await api.GetUpdatableResult(actionCtx, activeResultId)
          if (result) {
            result.Title = "i18n:failed_to_send"
            result.Tails = []
            const errorSendingTpl = await api.GetTranslation(actionCtx, "error_sending")
            result.SubTitle = fileName ? util.format(errorSendingTpl, fileName, errorMsg) : errorMsg
            result.Actions = [
              {
                Name: "i18n:retry_send",
                Icon: actionIcons.retry,
                PreventHideAfterAction: true,
                Action: createSendAction(targetDevice, payload, activeResultId)
              },
              {
                Name: "i18n:refresh_devices",
                Icon: actionIcons.update,
                PreventHideAfterAction: true,
                Action: async () => {
                  deviceList?.resume()
                  await refreshDevices(actionCtx)
                }
              }
            ]
            await api.UpdateResult(actionCtx, result)
          }
        } catch {
          // The query may have changed before the transfer failed.
        }
      }
      const sent = typeof payload === "string" ? await sendText(targetDevice, payload, updateProgress, reportError) : await sendFiles(targetDevice, payload, updateProgress, reportError)

      if (!sent) return
      await updateProgress(totalCount, totalCount, "")
      try {
        const successTpl = await api.GetTranslation(actionCtx, "successfully_sent")
        const unit = await api.GetTranslation(actionCtx, unitKey)
        await api.Notify(actionCtx, util.format(successTpl, totalCount, unit, targetDevice.alias))
        await api.Log(actionCtx, "Info", `Successfully sent to ${targetDevice.alias}`)
      } catch {
        // A notification failure must not change the transfer outcome.
      }
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : "Unknown error"
      await api.Notify(actionCtx, `Failed to send: ${errorMsg}`)
      await api.Log(actionCtx, "Error", `Failed to send: ${errorMsg}`)

      // Show error in result
      try {
        const result = await api.GetUpdatableResult(actionCtx, activeResultId)
        if (result) {
          result.Title = "i18n:failed_to_send"
          result.Tails = []
          result.SubTitle = errorMsg
          await api.UpdateResult(actionCtx, result)
        }
      } catch {
        // Ignore error
      }
    }
  }
}

export const plugin = {
  init: async (ctx: Context, initParams: PluginInitParams) => {
    api = initParams.API
    await api.Log(ctx, "Info", "LocalSend plugin initialized")
    stopped = false
    let closeDiscovery: (() => void) | undefined
    let closeReceiver: (() => Promise<void>) | undefined
    let receiveWatcher: fs.FSWatcher | undefined
    let notificationQueue = Promise.resolve()
    const refreshReceive = () => {
      if (visible?.kind === "history") void visible.sync()
    }
    const watchReceiveDirectory = () => {
      if (stopped || receiveWatcher || !fs.existsSync(receiveDirectory)) return
      try {
        receiveWatcher = fs.watch(receiveDirectory, { persistent: false }, () => {
          if (!fs.existsSync(receiveDirectory)) {
            receiveWatcher?.close()
            receiveWatcher = undefined
          }
          refreshReceive()
        })
        receiveWatcher.on("error", error => {
          receiveWatcher?.close()
          receiveWatcher = undefined
          void api.Log(ctx, "Error", `Receive folder watcher failed: ${error}`).catch(() => {})
        })
      } catch (error) {
        void api.Log(ctx, "Error", `Receive folder watcher failed: ${error}`).catch(() => {})
      }
    }
    await api.OnUnload(ctx, async () => {
      stopped = true
      visible?.close()
      if (scanTimer) clearTimeout(scanTimer)
      closeDiscovery?.()
      receiveWatcher?.close()
      await closeReceiver?.()
    })
    try {
      const cacheDir = await api.GetCacheFolder(ctx)
      try {
        receiveHistory = new ReceiveHistory(receiveDirectory)
        if ((initParams as PluginInitParams & { BackgroundAllowed?: boolean }).BackgroundAllowed !== false) watchReceiveDirectory()
      } catch (error) {
        await api.Log(ctx, "Error", `Failed to load receive history: ${error}`)
      }
      // Older Wox hosts run persistently and omit the permission snapshot.
      if ((initParams as PluginInitParams & { BackgroundAllowed?: boolean }).BackgroundAllowed === false) return
      const receiver = await startReceiver(
        cacheDir,
        receiveDirectory,
        (filePath, sessionId, sender, receivedFiles) => {
          try {
            receiveHistory?.record({ filePath, sessionId, sender, receivedAt: new Date().toISOString() })
          } catch (error) {
            void api.Log(ctx, "Error", `Failed to save receive history: ${error}`).catch(() => {})
          }
          watchReceiveDirectory()
          refreshReceive()
          notificationQueue = notificationQueue
            .then(async () => {
              const counts = { image: 0, video: 0, audio: 0, file: 0 }
              for (const file of receivedFiles) {
                const extension = path.extname(file).toLowerCase()
                const type = IMAGE_EXTENSIONS.has(extension) ? "image" : VIDEO_EXTENSIONS.has(extension) ? "video" : AUDIO_EXTENSIONS.has(extension) ? "audio" : "file"
                counts[type]++
              }
              const parts = await Promise.all(
                (Object.entries(counts) as Array<[keyof typeof counts, number]>)
                  .filter(([, count]) => count > 0)
                  .map(async ([type, count]) => {
                    const template = await api.GetTranslation(ctx, `received_${type}_${count === 1 ? "one" : "many"}`)
                    return util.format(template, count)
                  })
              )
              const result = await (api as ToastAPI).ShowToastMsg(ctx, {
                Title: "i18n:received_title",
                Message: parts.join(" · "),
                Action: {
                  Name: "i18n:view_receive_history",
                  Action: async actionCtx => {
                    await api.ShowApp(actionCtx)
                    await api.ChangeQuery(actionCtx, { QueryType: "input", QueryText: "receive " })
                  }
                }
              })
              if (!result.Success) await api.Log(ctx, "Error", `Could not show received file notification: ${result.ErrMsg}`)
            })
            .catch(error => {
              void api.Log(ctx, "Error", `Could not show received file notification: ${error}`).catch(() => {})
            })
        },
        53317,
        observeDevice
      )
      closeReceiver = receiver.close
      if (stopped) {
        await receiver.close()
        return
      }
      configureSender(receiver.identity, receiver.credentials)
      try {
        closeDiscovery = await startDiscovery(
          receiver.identity,
          receiver.credentials,
          error => {
            void api.Log(ctx, "Error", `LocalSend multicast failed: ${error}`).catch(() => {})
          },
          observeDevice
        )
      } catch (error) {
        await api.Log(ctx, "Error", `LocalSend multicast failed: ${error}`)
      }
      if (stopped) {
        closeDiscovery?.()
        await receiver.close()
        return
      }
      await api.Log(ctx, "Info", `LocalSend receiver listening as ${receiver.identity.alias} on port ${receiver.identity.port}`)
      startBackgroundDiscovery(ctx)
    } catch (error) {
      await api.Log(ctx, "Error", `LocalSend receiver failed: ${error}`)
      await api.Notify(ctx, `LocalSend receiver failed: ${error}`)
    }
  },

  query: async (ctx: Context, query: Query): Promise<Result[]> => {
    visible?.close()
    visible = undefined
    latestQuery = query
    const show = (kind: "devices" | "history", read: () => ResultRow[]) => {
      const list = new VisibleResults(api, ctx, query, kind, read)
      if (latestQuery === query && !stopped) visible = list
      return list.initial()
    }
    const handoff = query.Type === "input" && !query.Search.trim() ? query.ContextData : undefined
    const handoffFile = handoff?.[HANDOFF_FILE_PATH_KEY]
    const handoffText = handoff?.[HANDOFF_TEXT_KEY]
    if (query.Type === "input" && query.TriggerKeyword === "receive" && handoffFile === undefined && !handoffText) {
      const [from, count] = await Promise.all([api.GetTranslation(ctx, "receive_sender"), api.GetTranslation(ctx, "receive_count")])
      return show("history", () => receiveHistoryRows(query.Search, from, count))
    }
    let payload: SendPayload | undefined
    let transientPayload = false
    if (handoffText) {
      payload = handoffText
      transientPayload = true
    } else if (handoffFile !== undefined) {
      const stats = path.isAbsolute(handoffFile) ? await fs.promises.stat(handoffFile).catch(() => undefined) : undefined
      if (!stats?.isFile()) {
        return [{ Title: "i18n:no_files", SubTitle: "i18n:handoff_file_missing", Icon: { ImageType: "relative", ImageData: "images/app.svg" } }]
      }
      payload = [handoffFile]
      transientPayload = true
    } else if (query.Type === "selection") {
      if (!query.Selection?.FilePaths?.length) return []
      const filePaths = expandDirectories(query.Selection.FilePaths)
      if (filePaths.length === 0) {
        return [{ Title: "i18n:no_files", SubTitle: "i18n:folders_empty", Icon: { ImageType: "relative", ImageData: "images/app.svg" } }]
      }
      payload = filePaths
      transientPayload = true
    } else if (query.Search.trim() !== "") {
      payload = query.Search
    }

    if (!stopped && !currentScan && Date.now() - lastScanStartedAt >= QUERY_SCAN_INTERVAL_MS) {
      void refreshDevices(ctx)
    }
    const [sendTo, filesToSend] = await Promise.all([payload ? api.GetTranslation(ctx, "send_to") : "", Array.isArray(payload) && payload.length > 1 ? api.GetTranslation(ctx, "files_to_send") : ""])
    return show("devices", () => deviceRows(payload, sendTo, filesToSend, !transientPayload))
  },

  restoreQueryResult: async (ctx: Context, request: RestoreQueryResultRequest): Promise<Result | null> => {
    const kind = request.Data.kind
    if (kind === "receive") {
      const sessionId = request.Data.sessionId
      if (!sessionId) return null
      const transfer = (receiveHistory?.list() || []).find(item => item.sessionId === sessionId)
      if (!transfer || !transfer.files.length) return null
      const [fromTemplate, countTemplate] = await Promise.all([api.GetTranslation(ctx, "receive_sender"), api.GetTranslation(ctx, "receive_count")])
      return buildReceiveHistoryResult(transfer, fromTemplate, countTemplate, new Date(), "")
    }

    if (kind === "device" || kind === "send-text") {
      const fingerprint = request.Data.fingerprint || ""
      const ip = request.Data.ip || ""
      let device = findCachedDevice(fingerprint, ip)
      if (!device && !hasScanned && !stopped) {
        await refreshDevices(ctx)
        device = findCachedDevice(fingerprint, ip)
      }
      if (!device) {
        throw new Error(`LocalSend device unavailable: ${fingerprint || ip}`)
      }
      if (kind === "send-text") {
        const text = request.Data.text
        if (!text) return null
        const sendToTpl = await api.GetTranslation(ctx, "send_to")
        return buildDeviceResult(device, text, sendToTpl, "", "", true)
      }
      return buildDeviceResult(device, undefined, "", "", "", true)
    }

    return null
  }
} satisfies Plugin

function findCachedDevice(fingerprint: string, ip: string): LocalSendDevice | undefined {
  if (fingerprint) {
    const byFingerprint = cachedDevices.find(device => device.fingerprint === fingerprint)
    if (byFingerprint) return byFingerprint
  }
  if (ip) {
    return cachedDevices.find(device => device.ip === ip)
  }
  return undefined
}

function buildReceiveHistoryResult(
  transfer: ReturnType<ReceiveHistory["list"]>[number],
  fromTemplate: string,
  countTemplate: string,
  now: Date,
  id: string
): Result {
  const received = new Date(transfer.receivedAt)
  const today = received.getFullYear() === now.getFullYear() && received.getMonth() === now.getMonth() && received.getDate() === now.getDate()
  const time = today
    ? received.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
    : received.toLocaleString(undefined, { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
  const singleFile = transfer.files.length === 1 ? transfer.files[0] : undefined
  const extension = singleFile ? path.extname(singleFile).toLowerCase() : ""
  const copyType = extension === ".txt" ? "text" : COPYABLE_IMAGE_EXTENSIONS.has(extension) ? "image" : undefined
  const actions: ResultAction[] = []
  if (singleFile && copyType) {
    actions.push({
      Name: `i18n:copy_${copyType}`,
      Icon: { ImageType: "svg", ImageData: COPY_ICON },
      IsDefault: true,
      Action: async actionCtx => {
        try {
          if (copyType === "text") {
            const text = await fs.promises.readFile(singleFile, "utf8")
            await api.Copy(actionCtx, { type: "text", text })
          } else {
            await fs.promises.access(singleFile, fs.constants.R_OK)
            await api.Copy(actionCtx, { type: "image", text: "", woxImage: { ImageType: "absolute", ImageData: singleFile } })
          }
        } catch (error) {
          const template = await api.GetTranslation(actionCtx, `copy_${copyType}_failed`)
          await api.Notify(actionCtx, util.format(template, String(error)))
        }
      }
    })
  }
  actions.push({
    Name: "i18n:open_receive_folder",
    Icon: actionIcons.openContainingFolder,
    ...(copyType ? { Hotkey: "ctrl+enter" } : { IsDefault: true }),
    Action: async actionCtx => {
      try {
        await fs.promises.access(transfer.directory)
        const command = process.platform === "win32" ? "explorer.exe" : process.platform === "darwin" ? "open" : "xdg-open"
        await new Promise<void>((resolve, reject) => {
          const child = spawn(command, [transfer.directory], { detached: true, stdio: "ignore" })
          child.once("error", reject)
          child.once("spawn", () => {
            child.unref()
            resolve()
          })
        })
      } catch (error) {
        const template = await api.GetTranslation(actionCtx, "open_folder_failed")
        await api.Notify(actionCtx, util.format(template, String(error)))
      }
    }
  })

  return {
    Id: id,
    IdentityKey: `receive:${transfer.sessionId}`,
    Title: transfer.files.length ? path.basename(transfer.files[0]) : "i18n:receive_no_files",
    SubTitle: `${util.format(fromTemplate, transfer.sender)} · ${time}`,
    Group: today ? "i18n:receive_today" : "i18n:receive_history",
    GroupScore: today ? 2 : 1,
    Score: received.getTime(),
    Tails: transfer.files.length > 1 ? [{ Type: "text", Text: util.format(countTemplate, transfer.files.length) }] : [],
    Icon: { ImageType: "relative", ImageData: "images/app.svg" },
    Preview:
      transfer.files.length === 1
        ? { PreviewType: "file", PreviewData: transfer.files[0] }
        : { PreviewType: "text", PreviewData: transfer.files.map(file => `• ${path.basename(file)}`).join("\n") },
    Actions: actions,
    ...(transfer.files.length > 0
      ? {
          Restore: {
            Data: {
              kind: "receive",
              sessionId: transfer.sessionId
            }
          }
        }
      : {})
  }
}

function receiveHistoryRows(search: string, fromTemplate: string, countTemplate: string): ResultRow[] {
  const term = search.trim().toLowerCase()
  const transfers = (receiveHistory?.list() || []).filter(
    transfer => !term || transfer.sender.toLowerCase().includes(term) || transfer.files.some(file => path.basename(file).toLowerCase().includes(term))
  )
  const now = new Date()
  const results: ResultRow[] = transfers.map(transfer => {
    const received = new Date(transfer.receivedAt)
    const today = received.getFullYear() === now.getFullYear() && received.getMonth() === now.getMonth() && received.getDate() === now.getDate()
    return {
      // Group and score can only be set when Wox adds a row.
      key: JSON.stringify([transfer.sessionId, transfer.receivedAt, today]),
      version: JSON.stringify(transfer),
      render: id => buildReceiveHistoryResult(transfer, fromTemplate, countTemplate, now, id)
    }
  })
  if (!results.length) results.push({ key: "", version: "empty", render: id => ({ Id: id, Title: "i18n:receive_empty", Icon: { ImageType: "relative", ImageData: "images/app.svg" } }) })
  return results
}

function buildDeviceResult(
  device: LocalSendDevice,
  payload: SendPayload | undefined,
  sendToTpl: string,
  filesToSend: string,
  resultId: string,
  restorable: boolean
): Result {
  const files = Array.isArray(payload) ? payload : []
  const deviceKey = device.fingerprint || device.ip
  const result: Result = {
    Id: resultId,
    Title: payload ? util.format(sendToTpl, device.alias) : device.alias,
    SubTitle: formatDeviceSubtitle(device),
    Icon: { ImageType: "relative", ImageData: "images/app.svg" }
  }
  if (restorable && (payload === undefined || typeof payload === "string")) {
    result.IdentityKey = typeof payload === "string" ? `send-text:${deviceKey}:${payload}` : `device:${deviceKey}`
    // Discovered peers have volatile LAN IPs and availability, so exclude from Homepage and refresh dynamically.
    result.Restore = {
      Dynamic: true,
      ExcludeFromHomepage: true,
      Data: {
        kind: typeof payload === "string" ? "send-text" : "device",
        fingerprint: device.fingerprint,
        ip: device.ip,
        ...(typeof payload === "string" ? { text: payload } : {})
      }
    }
  }
  if (payload) {
    result.Preview = {
      PreviewType: files.length === 1 ? "file" : "text",
      PreviewData: typeof payload === "string" ? payload : files.length === 1 ? files[0] : `${filesToSend}\n${files.map(p => `• ${p}`).join("\n")}`,
      PreviewProperties: {
        "i18n:device_label": device.alias,
        "i18n:ip_label": device.ip,
        "i18n:protocol_label": device.protocol.toUpperCase(),
        ...(files.length ? { "i18n:file_count_label": files.length.toString() } : {})
      }
    }
    result.Actions = [
      {
        Name: "i18n:send",
        Icon: actionIcons.send,
        PreventHideAfterAction: true,
        Action: createSendAction(device, payload, resultId)
      }
    ]
  }
  return result
}

function deviceRows(payload: SendPayload | undefined, sendToTpl: string, filesToSend: string, restorable: boolean): ResultRow[] {
  if (!cachedDevices.length) {
    const waiting = !hasScanned || !!currentScan
    return [
      {
        key: "",
        version: waiting ? "scanning" : "empty",
        render: id => ({
          Id: id,
          Title: waiting ? "i18n:scanning" : "i18n:no_devices_found",
          SubTitle: waiting ? "i18n:please_wait" : "i18n:check_localsend",
          Icon: { ImageType: "relative", ImageData: "images/app.svg" },
          Actions: waiting
            ? []
            : [
                {
                  Name: "i18n:retry",
                  Icon: actionIcons.retry,
                  IsDefault: true,
                  PreventHideAfterAction: true,
                  Action: async ctx => {
                    const scan = refreshDevices(ctx)
                    if (visible?.kind === "devices") await visible.sync()
                    await scan
                  }
                }
              ]
        })
      }
    ]
  }
  return cachedDevices.map(device => ({
    key: device.fingerprint || device.ip,
    version: JSON.stringify(device),
    render: resultId => buildDeviceResult(device, payload, sendToTpl, filesToSend, resultId, restorable)
  }))
}

function formatDeviceSubtitle(device: LocalSendDevice): string {
  const parts: string[] = []
  if (device.deviceModel) {
    parts.push(device.deviceModel)
  }
  parts.push(device.ip)
  if (device.deviceType) {
    parts.push(device.deviceType)
  }
  return parts.join(" • ")
}
