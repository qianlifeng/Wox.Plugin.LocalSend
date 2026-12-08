import { Context, PluginInitParams, PublicAPI, Query } from "@wox-launcher/wox-plugin"
import { findDevices, LocalSendDevice, startDiscovery } from "./discovery"
import { startReceiver } from "./receiver"
import { sendFiles, sendText } from "./transfer"
import { ReceiveHistory } from "./history"
import * as fs from "fs"
import * as os from "os"
import * as path from "path"
import { spawn } from "child_process"
import { EventEmitter } from "events"

jest.mock("os", () => ({ ...jest.requireActual("os"), homedir: jest.fn() }))
jest.mock("child_process", () => ({ spawn: jest.fn() }))
jest.mock("./discovery", () => ({ findDevices: jest.fn(), startDiscovery: jest.fn().mockResolvedValue(() => {}) }))
jest.mock("./receiver", () => ({ startReceiver: jest.fn().mockResolvedValue({ identity: { alias: "Wox - test", port: 53317 }, close: jest.fn() }) }))
jest.mock("./transfer", () => ({ sendFiles: jest.fn(), sendText: jest.fn(), configureSender: jest.fn() }))

const ctx = {} as Context
const phone = { alias: "Phone", fingerprint: "phone", ip: "192.168.1.2", port: 53317, protocol: "https", version: "2.0", deviceModel: null, deviceType: "mobile" } as LocalSendDevice
const tablet = { ...phone, alias: "Tablet", fingerprint: "tablet", ip: "192.168.1.3" }
const query = (type: "input" | "selection", overrides = {}) => ({ Id: "query-id", SessionId: "session-id", Type: type, TriggerKeyword: "send", Search: "", ...overrides }) as Query

it("lists cached devices and refreshes visible results after background scans", async () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "plugin.json"), "utf8")) as { Features: Array<{ Name: string }>; I18n: Record<string, Record<string, string>> }
  expect(manifest.Features).toContainEqual({ Name: "ignoreAutoScore" })
  jest.useFakeTimers()
  jest.setSystemTime(new Date(2026, 10, 1, 12, 0, 0))
  let finishScan!: (devices: LocalSendDevice[]) => void
  const scan = jest.mocked(findDevices)
  scan.mockImplementationOnce(
    () =>
      new Promise(resolve => {
        finishScan = resolve
      })
  )
  scan.mockResolvedValueOnce([tablet])
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "wox-index-test-"))
  jest.mocked(os.homedir).mockReturnValue(cacheDir)
  const { plugin } = await import("./index")
  let chinese = false
  const removeResult = jest.fn().mockResolvedValue({ Success: true })
  const api = {
    Log: jest.fn().mockResolvedValue(undefined),
    OnUnload: jest.fn().mockResolvedValue(undefined),
    GetCacheFolder: jest.fn().mockResolvedValue(cacheDir),
    GetTranslation: jest
      .fn()
      .mockImplementation(
        async (_ctx: Context, key: string) =>
          (({ send_to: "Send to %s", files_to_send: chinese ? "待发送文件:" : "Files to send:", receive_sender: "From %s", receive_count: "%d files" }) as Record<string, string>)[key] ||
          (key.startsWith("received_") ? manifest.I18n[chinese ? "zh_CN" : "en_US"][key] : undefined) ||
          key
      ),
    Notify: jest.fn().mockResolvedValue(undefined),
    Copy: jest.fn().mockResolvedValue(undefined),
    ShowToastMsg: jest.fn().mockResolvedValue({ Success: true, ErrMsg: "" }),
    ShowApp: jest.fn().mockResolvedValue(undefined),
    ChangeQuery: jest.fn().mockResolvedValue(undefined),
    GetUpdatableResult: jest.fn().mockResolvedValue({}),
    PushResults: jest.fn().mockResolvedValue(true),
    RemoveResult: removeResult,
    UpdateResult: jest.fn().mockResolvedValue(true)
  } as unknown as PublicAPI

  await plugin.init(ctx, { API: api } as PluginInitParams)
  const selectionQuery = query("selection", { Selection: { FilePaths: [__filename] } })
  const initial = await plugin.query(ctx, selectionQuery)
  expect(initial[0].Title).toBe("i18n:scanning")
  expect(scan).toHaveBeenCalledTimes(1)

  finishScan([phone, tablet])
  await jest.advanceTimersByTimeAsync(0)
  const preview = { PreviewType: "file", PreviewData: __filename }
  expect(api.UpdateResult).toHaveBeenCalledWith(ctx, expect.objectContaining({ Id: initial[0].Id, Title: "Send to Phone", Preview: expect.objectContaining(preview) }))
  expect(api.PushResults).toHaveBeenCalledWith(ctx, selectionQuery, [expect.objectContaining({ Title: "Send to Tablet", Preview: expect.objectContaining(preview) })])
  const appended = jest.mocked(api.PushResults).mock.calls[0][2][0]
  const discovered = jest.mocked(startDiscovery).mock.calls[0][3]!
  discovered(tablet)
  discovered(tablet)
  await jest.advanceTimersByTimeAsync(0)
  expect(api.UpdateResult).toHaveBeenCalledTimes(1)
  expect(api.PushResults).toHaveBeenCalledTimes(1)
  const renamed = { ...tablet, alias: "Renamed" }
  discovered(renamed)
  await jest.advanceTimersByTimeAsync(0)
  expect(api.UpdateResult).toHaveBeenLastCalledWith(ctx, expect.objectContaining({ Id: appended.Id, Title: "Send to Renamed" }))
  const updated = jest.mocked(api.UpdateResult).mock.calls[1][1]
  const actionForUpdatedDevice = updated.Actions![0]
  if (!("Action" in actionForUpdatedDevice)) throw new Error("Expected a send action")
  jest.mocked(sendFiles).mockResolvedValueOnce(true)
  await actionForUpdatedDevice.Action(ctx, {} as never)
  expect(sendFiles).toHaveBeenCalledWith(expect.objectContaining(renamed), [__filename], expect.any(Function), expect.any(Function))
  jest.mocked(sendFiles).mockClear()
  discovered(tablet)
  const listed = await plugin.query(ctx, query("input"))
  expect(listed.map(result => result.Title)).toEqual(["Phone", "Tablet"])
  expect(scan).toHaveBeenCalledTimes(1)
  expect((await plugin.query(ctx, query("input", { TriggerKeyword: "custom" }))).length).toBe(2)

  const message = "  剪贴板\r\nHello 🙂\n "
  const messagePicker = await plugin.query(ctx, query("input", { TriggerKeyword: "share", ContextData: { "localsend.text": message } }))
  expect(messagePicker.map(result => result.Title)).toEqual(["Send to Phone", "Send to Tablet"])
  expect(messagePicker[0].Preview).toMatchObject({ PreviewType: "text", PreviewData: message })
  expect(sendText).not.toHaveBeenCalled()
  const sendMessage = messagePicker[0].Actions![0]
  if (!("Action" in sendMessage)) throw new Error("Expected a send action")
  jest.mocked(sendText).mockResolvedValueOnce(true)
  await sendMessage.Action(ctx, {} as never)
  expect(sendText).toHaveBeenLastCalledWith(expect.objectContaining({ fingerprint: phone.fingerprint }), message, expect.any(Function), expect.any(Function))

  const typedMessage = "phone  你好 🙂 "
  const typedPicker = await plugin.query(ctx, query("input", { Search: typedMessage }))
  expect(typedPicker.map(result => result.Title)).toEqual(["Send to Phone", "Send to Tablet"])
  expect(typedPicker[1].Preview).toMatchObject({ PreviewType: "text", PreviewData: typedMessage })
  expect(sendText).toHaveBeenCalledTimes(1)
  const sendTypedMessage = typedPicker[1].Actions![0]
  if (!("Action" in sendTypedMessage)) throw new Error("Expected a send action")
  jest.mocked(sendText).mockResolvedValueOnce(true)
  await sendTypedMessage.Action(ctx, {} as never)
  expect(sendText).toHaveBeenLastCalledWith(expect.objectContaining({ fingerprint: tablet.fingerprint }), typedMessage, expect.any(Function), expect.any(Function))

  const imagePath = path.join(cacheDir, "剪贴板 image.png")
  fs.writeFileSync(imagePath, "image")
  const handoff = query("input", { TriggerKeyword: "share", ContextData: { "localsend.filePath": imagePath } })
  const picker = await plugin.query(ctx, handoff)
  expect(picker.map(result => result.Title)).toEqual(["Send to Phone", "Send to Tablet"])
  expect(picker[0].Preview).toMatchObject({ PreviewType: "file", PreviewData: imagePath })
  expect(sendFiles).not.toHaveBeenCalled()
  const sendImage = picker[0].Actions![0]
  if (!("Action" in sendImage)) throw new Error("Expected a send action")
  jest.mocked(sendFiles).mockResolvedValueOnce(true)
  await sendImage.Action(ctx, {} as never)
  expect(sendFiles).toHaveBeenLastCalledWith(expect.objectContaining({ fingerprint: phone.fingerprint }), [imagePath], expect.any(Function), expect.any(Function))
  fs.unlinkSync(imagePath)
  expect(await plugin.query(ctx, handoff)).toMatchObject([{ Title: "i18n:no_files", SubTitle: "i18n:handoff_file_missing" }])

  const selected = await plugin.query(ctx, query("selection", { Selection: { FilePaths: [__filename] } }))
  expect(selected.map(result => result.Title)).toEqual(["Send to Phone", "Send to Tablet"])
  expect(selected.every(result => result.Actions?.length === 1)).toBe(true)
  expect(selected[0].Preview).toMatchObject({ PreviewType: "file", PreviewData: __filename })
  const secondFile = path.join(__dirname, "index.ts")
  const multiple = await plugin.query(ctx, query("selection", { Selection: { FilePaths: [__filename, secondFile] } }))
  expect(multiple[0].Preview).toMatchObject({ PreviewType: "text", PreviewData: `Files to send:\n• ${__filename}\n• ${secondFile}` })
  chinese = true
  const translated = await plugin.query(ctx, query("selection", { Selection: { FilePaths: [__filename, secondFile] } }))
  expect(translated[0].Preview?.PreviewData).toBe(`待发送文件:\n• ${__filename}\n• ${secondFile}`)
  chinese = false
  const updates: Array<{ Title?: string; Tails?: unknown[] }> = []
  jest.mocked(api.UpdateResult).mockImplementation(async (_ctx, result) => {
    updates.push(JSON.parse(JSON.stringify(result)))
    return true
  })
  const send = selected[0].Actions![0]
  if (!("Action" in send)) throw new Error("Expected a send action")
  jest.mocked(sendFiles).mockImplementationOnce(async (_device, _files, progress) => {
    await progress?.(0, 1, "file.txt")
    return true
  })
  await send.Action(ctx, {} as never)
  expect(updates[updates.length - 1].Tails).toEqual([expect.objectContaining({ Type: "image", Image: expect.objectContaining({ ImageType: "svg" }), Tooltip: "send_complete" })])
  const successNotifications = jest.mocked(api.Notify).mock.calls.length
  jest.mocked(sendFiles).mockImplementationOnce(async (_device, _files, _progress, onError) => {
    await onError?.(new Error("rejected"), "")
    return false
  })
  await send.Action(ctx, {} as never)
  expect(updates[updates.length - 1]).toMatchObject({ Title: "i18n:failed_to_send", Tails: [] })
  expect(jest.mocked(api.Notify).mock.calls.length).toBe(successNotifications)
  await jest.advanceTimersByTimeAsync(60_000)
  expect(scan).toHaveBeenCalledTimes(2)
  const beforeExpiry = await plugin.query(ctx, query("input"))
  expect(beforeExpiry.map(result => result.Title)).toEqual(["Phone", "Tablet"])
  scan.mockResolvedValueOnce([])
  await jest.advanceTimersByTimeAsync(60_000)
  expect(removeResult).toHaveBeenCalledWith(ctx, { ResultId: beforeExpiry[0].Id })
  expect((await plugin.query(ctx, query("input"))).map(result => result.Title)).toEqual(["Tablet"])
  scan.mockResolvedValueOnce([])
  await jest.advanceTimersByTimeAsync(60_000)
  const empty = (await plugin.query(ctx, query("input", { ContextData: { "localsend.filePath": __filename } })))[0]
  expect(empty.Title).toBe("i18n:no_devices_found")
  expect(empty.Actions?.[0]).toMatchObject({ Name: "i18n:retry", IsDefault: true, PreventHideAfterAction: true })
  let finishRetry!: (devices: LocalSendDevice[]) => void
  scan.mockImplementationOnce(
    () =>
      new Promise(resolve => {
        finishRetry = resolve
      })
  )
  const action = empty.Actions![0]
  if (!("Action" in action)) throw new Error("Expected a retry action")
  const firstRetry = action.Action(ctx, {} as never)
  const secondRetry = action.Action(ctx, {} as never)
  await jest.advanceTimersByTimeAsync(0)
  expect(api.UpdateResult).toHaveBeenCalledWith(ctx, expect.objectContaining({ Id: empty.Id, Title: "i18n:scanning", Actions: [] }))
  expect(scan).toHaveBeenCalledTimes(5)
  finishRetry([])
  await Promise.all([firstRetry, secondRetry])
  expect(api.UpdateResult).toHaveBeenLastCalledWith(ctx, expect.objectContaining({ Id: empty.Id, Title: "i18n:no_devices_found" }))
  expect((await plugin.query(ctx, query("input")))[0].Title).toBe("i18n:no_devices_found")
  await jest.advanceTimersByTimeAsync(16_000)
  let finishAutomatic!: (devices: LocalSendDevice[]) => void
  scan.mockImplementationOnce(
    () =>
      new Promise(resolve => {
        finishAutomatic = resolve
      })
  )
  expect((await plugin.query(ctx, query("input")))[0].Title).toBe("i18n:scanning")
  await jest.advanceTimersByTimeAsync(0)
  expect(scan).toHaveBeenCalledTimes(6)
  discovered(phone)
  await jest.advanceTimersByTimeAsync(0)
  expect((await plugin.query(ctx, query("input"))).map(result => result.Title)).toEqual(["Phone"])
  finishAutomatic([])
  await jest.advanceTimersByTimeAsync(0)
  expect((await plugin.query(ctx, query("input"))).map(result => result.Title)).toEqual(["Phone"])
  discovered(tablet)
  await jest.advanceTimersByTimeAsync(0)
  expect((await plugin.query(ctx, query("input"))).map(result => result.Title)).toEqual(["Phone", "Tablet"])
  const receive = jest.mocked(startReceiver).mock.calls[0][2]
  const root = path.join(cacheDir, "Downloads", "LocalSend")
  const transfer1 = path.join(root, "transfer-1")
  const transfer2 = path.join(root, "transfer-2")
  fs.mkdirSync(transfer1, { recursive: true })
  fs.mkdirSync(transfer2, { recursive: true })
  for (const file of [path.join(transfer1, "one.txt"), path.join(transfer1, "two.txt"), path.join(transfer2, "three.txt")]) fs.writeFileSync(file, "data")
  fs.writeFileSync(path.join(transfer2, "three.txt"), "可口可乐\n第二行")
  const receiveQuery = query("input", { TriggerKeyword: "receive", Id: "history" })
  const [emptyHistory] = await plugin.query(ctx, receiveQuery)
  receive(path.join(transfer1, "one.txt"), "transfer-1", "Phone", ["one.txt"])
  await jest.advanceTimersByTimeAsync(0)
  expect(api.PushResults).toHaveBeenLastCalledWith(ctx, receiveQuery, [expect.objectContaining({ Title: "one.txt" })])
  expect(removeResult).toHaveBeenCalledWith(ctx, { ResultId: emptyHistory.Id })
  const firstHistoryRow = jest.mocked(api.PushResults).mock.calls.slice(-1)[0][2][0]
  receive(path.join(transfer1, "two.txt"), "transfer-1", "Phone", ["one.txt", "two.txt"])
  await jest.advanceTimersByTimeAsync(1000)
  expect(api.UpdateResult).toHaveBeenCalledWith(ctx, expect.objectContaining({ Id: firstHistoryRow.Id, Tails: [{ Type: "text", Text: "2 files" }] }))
  receive(path.join(transfer2, "three.txt"), "transfer-2", "Tablet", ["photo.JPG", "photo.heic", "clip.mp4", "sound.mp3", "three.txt"])
  await jest.advanceTimersByTimeAsync(0)
  const toastCalls = (api as unknown as { ShowToastMsg: jest.Mock }).ShowToastMsg.mock.calls
  const toast = toastCalls[toastCalls.length - 1][1]
  expect(toast.Title).toBe("i18n:received_title")
  expect(toastCalls[0][1].Message).toBe("1 file")
  expect(toastCalls[1][1].Message).toBe("2 files")
  expect(toast.Message).toBe("2 images · 1 video · 1 audio file · 1 file")
  chinese = true
  receive(path.join(transfer2, "three.txt"), "transfer-2", "Tablet", ["photo.jpg", "photo.heic", "three.txt"])
  await jest.advanceTimersByTimeAsync(0)
  expect(toastCalls[toastCalls.length - 1][1].Message).toBe("2 张图片 · 1 个文件")
  chinese = false
  expect(toast.Action.Name).toBe("i18n:view_receive_history")
  await toast.Action.Action(ctx)
  expect(api.ShowApp).toHaveBeenCalledWith(ctx)
  expect(api.ChangeQuery).toHaveBeenCalledWith(ctx, { QueryType: "input", QueryText: "receive " })
  const old = path.join(root, "old-transfer")
  fs.mkdirSync(old)
  fs.writeFileSync(path.join(old, "older.jpg"), "data")
  new ReceiveHistory(root).record({ sessionId: "old-transfer", sender: "Laptop", filePath: path.join(old, "older.jpg"), receivedAt: new Date(2026, 9, 31, 23, 59).toISOString() })
  const history = await plugin.query(ctx, query("input", { TriggerKeyword: "receive" }))
  expect(history.map(result => result.Title)).toEqual(["three.txt", "one.txt", "older.jpg"])
  expect(history.map(result => result.Group)).toEqual(["i18n:receive_today", "i18n:receive_today", "i18n:receive_history"])
  expect(history.map(result => result.GroupScore)).toEqual([2, 2, 1])
  expect(history[0].Score!).toBeGreaterThan(history[1].Score!)
  expect(history[1].Score!).toBeGreaterThan(history[2].Score!)
  expect(history[0].SubTitle).toContain("From Tablet")
  expect(history[0].Tails).toEqual([])
  expect(history[1].Tails).toEqual([{ Type: "text", Text: "2 files" }])
  expect(history[0].Preview).toMatchObject({ PreviewType: "file", PreviewData: path.join(transfer2, "three.txt") })
  expect(history[1].Preview?.PreviewType).toBe("text")
  expect(history[1].SubTitle).toContain("From Phone")
  expect(history[1].Preview?.PreviewData).toContain("one.txt")
  expect(history[1].Preview?.PreviewData).toContain("two.txt")
  expect(history[1].Actions?.[0]).toMatchObject({ Name: "i18n:open_receive_folder", IsDefault: true })
  expect(history[1].Actions?.[0].Hotkey).toBeUndefined()
  expect(history[1].Actions).toHaveLength(1)
  for (const [result, copyName] of [
    [history[0], "i18n:copy_text"],
    [history[2], "i18n:copy_image"]
  ] as const) {
    expect(result.Actions).toMatchObject([
      { Name: copyName, IsDefault: true },
      { Name: "i18n:open_receive_folder", Hotkey: "ctrl+enter" }
    ])
    expect(result.Actions?.[1].IsDefault).not.toBe(true)
  }
  const copy = history[0].Actions![0]
  if (!("Action" in copy)) throw new Error("Expected a copy action")
  await copy.Action(ctx, {} as never)
  expect(api.Copy).toHaveBeenCalledWith(ctx, { type: "text", text: "可口可乐\n第二行" })
  fs.unlinkSync(path.join(transfer2, "three.txt"))
  await copy.Action(ctx, {} as never)
  expect(api.Copy).toHaveBeenCalledTimes(1)
  expect(api.Notify).toHaveBeenCalledWith(ctx, expect.stringContaining("copy_text_failed"))
  fs.writeFileSync(path.join(transfer2, "three.txt"), "data")
  const copyImage = history[2].Actions![0]
  if (!("Action" in copyImage)) throw new Error("Expected a copy image action")
  await copyImage.Action(ctx, {} as never)
  expect(api.Copy).toHaveBeenCalledWith(ctx, { type: "image", text: "", woxImage: { ImageType: "absolute", ImageData: path.join(old, "older.jpg") } })
  fs.unlinkSync(path.join(old, "older.jpg"))
  await copyImage.Action(ctx, {} as never)
  expect(api.Copy).toHaveBeenCalledTimes(2)
  expect(api.Notify).toHaveBeenCalledWith(ctx, expect.stringContaining("copy_image_failed"))
  fs.writeFileSync(path.join(old, "older.jpg"), "data")
  const access = jest.spyOn(fs.promises, "access").mockResolvedValue(undefined)
  jest.mocked(spawn).mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), { unref: jest.fn() })
    setImmediate(() => child.emit("spawn"))
    return child as never
  })
  const command = process.platform === "win32" ? "explorer.exe" : process.platform === "darwin" ? "open" : "xdg-open"
  for (const [open, folder] of [
    [history[1].Actions![0], transfer1],
    [history[0].Actions![1], transfer2]
  ] as const) {
    if (!("Action" in open)) throw new Error("Expected an open-folder action")
    const opening = open.Action(ctx, {} as never)
    await jest.advanceTimersByTimeAsync(0)
    await opening
    expect(spawn).toHaveBeenLastCalledWith(command, [folder], { detached: true, stdio: "ignore" })
  }
  access.mockRestore()
  const filtered = await plugin.query(ctx, query("input", { TriggerKeyword: "receive", Search: "two" }))
  expect(filtered.map(result => result.Title)).toEqual(["one.txt"])
  if (path.dirname(transfer1) === root && path.basename(transfer1) === "transfer-1") fs.rmSync(transfer1, { recursive: true, force: true })
  const afterRemoval = await plugin.query(ctx, query("input", { TriggerKeyword: "receive" }))
  expect(afterRemoval.map(result => result.Title)).toEqual(["three.txt", "older.jpg"])
  const pdfDir = path.join(root, "pdf-transfer")
  const pdf = path.join(pdfDir, "report.pdf")
  fs.mkdirSync(pdfDir)
  fs.writeFileSync(pdf, "data")
  new ReceiveHistory(root).record({ sessionId: "pdf-transfer", sender: "Laptop", filePath: pdf, receivedAt: new Date().toISOString() })
  const [pdfResult] = await plugin.query(ctx, query("input", { TriggerKeyword: "receive", Search: "report.pdf" }))
  expect(pdfResult.Actions).toMatchObject([{ Name: "i18n:open_receive_folder", IsDefault: true }])
  expect(pdfResult.Actions?.[0].Hotkey).toBeUndefined()
  expect(pdfResult.IdentityKey).toBe("receive:pdf-transfer")
  expect(pdfResult.Restore).toEqual({ Data: { kind: "receive", sessionId: "pdf-transfer" } })
  expect(selected.every(result => result.Restore === undefined)).toBe(true)
  expect(messagePicker.every(result => result.Restore === undefined)).toBe(true)
  expect(typedPicker[0].IdentityKey).toBe(`send-text:${phone.fingerprint}:${typedMessage}`)
  expect(typedPicker[0].Restore).toEqual({
    Dynamic: true,
    ExcludeFromHomepage: true,
    Data: { kind: "send-text", fingerprint: phone.fingerprint, ip: phone.ip, text: typedMessage }
  })
  expect(listed[0].IdentityKey).toBe(`device:${phone.fingerprint}`)
  expect(listed[0].Restore).toEqual({
    Dynamic: true,
    ExcludeFromHomepage: true,
    Data: { kind: "device", fingerprint: phone.fingerprint, ip: phone.ip }
  })

  if (!plugin.restoreQueryResult) throw new Error("Expected restoreQueryResult")
  const restoredReceive = await plugin.restoreQueryResult(ctx, {
    IdentityKey: "receive:pdf-transfer",
    Data: { kind: "receive", sessionId: "pdf-transfer" },
    Title: pdfResult.Title,
    SubTitle: pdfResult.SubTitle || "",
    Icon: pdfResult.Icon,
    Env: {} as Query["Env"]
  })
  expect(restoredReceive?.Title).toBe("report.pdf")
  expect(restoredReceive?.Actions).toHaveLength(1)

  fs.rmSync(pdfDir, { recursive: true, force: true })
  const deletedReceive = await plugin.restoreQueryResult(ctx, {
    IdentityKey: "receive:pdf-transfer",
    Data: { kind: "receive", sessionId: "pdf-transfer" },
    Title: pdfResult.Title,
    SubTitle: pdfResult.SubTitle || "",
    Icon: pdfResult.Icon,
    Env: {} as Query["Env"]
  })
  expect(deletedReceive).toBeNull()

  const updatedPhone = { ...phone, alias: "New Phone", ip: "192.168.1.99" }
  discovered(updatedPhone)
  const restoredSend = await plugin.restoreQueryResult(ctx, {
    IdentityKey: `send-text:${phone.fingerprint}:hi`,
    Data: { kind: "send-text", fingerprint: phone.fingerprint, ip: phone.ip, text: "hi" },
    Title: "Send to Phone",
    SubTitle: phone.ip,
    Icon: listed[0].Icon,
    Env: {} as Query["Env"]
  })
  expect(restoredSend?.Title).toBe("Send to New Phone")
  expect(restoredSend?.SubTitle).toContain("192.168.1.99")

  await expect(
    plugin.restoreQueryResult(ctx, {
      IdentityKey: "device:missing-device",
      Data: { kind: "device", fingerprint: "missing-device", ip: "10.0.0.1" },
      Title: "Missing",
      SubTitle: "10.0.0.1",
      Icon: listed[0].Icon,
      Env: {} as Query["Env"]
    })
  ).rejects.toThrow("LocalSend device unavailable")

  const unload = jest.mocked(api.OnUnload).mock.calls[0][1]
  await unload(ctx)
  await jest.advanceTimersByTimeAsync(60_000)
  expect(scan).toHaveBeenCalledTimes(6)
  jest.useRealTimers()
  if (path.dirname(cacheDir) === os.tmpdir() && path.basename(cacheDir).startsWith("wox-index-test-")) fs.rmSync(cacheDir, { recursive: true, force: true })
})
