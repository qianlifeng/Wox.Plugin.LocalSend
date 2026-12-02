import * as https from "https"
import * as http from "http"
import * as os from "os"
import * as dgram from "dgram"
import { Context, PublicAPI } from "@wox-launcher/wox-plugin"
import { ReceiverIdentity } from "./receiver"

// LocalSend default configuration
const DEFAULT_PORT = 53317
const MULTICAST_ADDRESS = "224.0.0.167"
const MAX_SCAN_CONCURRENCY = 24
const MAX_PROBE_TIMEOUT_MS = 800
let identity: ReceiverIdentity
let credentials: { key: string; cert: string }
let multicastSocket: dgram.Socket | undefined
const multicastDevices = new Map<string, LocalSendDevice>()
let onDeviceFound: ((device: LocalSendDevice) => void) | undefined
const activeScanAborters = new Set<() => void>()

export interface ScanOptions {
  httpFallback?: boolean
}

export function isMulticastActive(): boolean {
  return Boolean(multicastSocket)
}

// Device type
export type DeviceType = "mobile" | "desktop" | "web" | "headless" | "server"

// LocalSend device information
export interface LocalSendDevice {
  alias: string
  version: string
  deviceModel: string | null
  deviceType: DeviceType | null
  fingerprint: string
  port: number
  protocol: "http" | "https"
  ip: string
  download?: boolean
}

function getLocalDeviceInfo(announce: boolean): ReceiverIdentity & { announce: boolean } {
  return { ...identity, announce }
}

// Get local IP address list
function getLocalIPs(): string[] {
  const interfaces = os.networkInterfaces()
  const ips: string[] = []
  for (const name in interfaces) {
    const iface = interfaces[name]
    if (iface) {
      for (const info of iface) {
        if (info.family === "IPv4" && !info.internal) {
          ips.push(info.address)
        }
      }
    }
  }
  return ips
}

// Skip link-local (169.254.0.0/16) and CGNAT/Tailscale (100.64.0.0/10) virtual interfaces during HTTP fallback sweeps.
function isScannableLanIP(ip: string): boolean {
  const parts = ip.split(".").map(Number)
  if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) {
    return false
  }
  if (parts[0] === 169 && parts[1] === 254) {
    return false
  }
  if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) {
    return false
  }
  return true
}

// Get device info via HTTP registration
async function registerWithDevice(
  ip: string,
  port: number,
  protocol: "http" | "https",
  probeTimeoutMs: number,
  agent?: http.Agent | https.Agent,
  activeRequests?: Set<http.ClientRequest>,
  isCancelled?: () => boolean
): Promise<LocalSendDevice | null> {
  if (isCancelled?.()) {
    return null
  }
  return new Promise(resolve => {
    let settled = false
    const finish = (device: LocalSendDevice | null) => {
      if (settled) return
      settled = true
      activeRequests?.delete(req)
      resolve(device)
    }

    const deviceInfo = getLocalDeviceInfo(false)
    const postData = JSON.stringify(deviceInfo)

    const options: https.RequestOptions = {
      hostname: ip,
      port: port,
      path: "/api/localsend/v2/register",
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(postData)
      },
      ...(agent ? { agent } : protocol === "https" ? { ...credentials, rejectUnauthorized: false } : {}),
      timeout: probeTimeoutMs
    }

    const client = protocol === "https" ? https : http
    const req = client.request(options, res => {
      let data = ""
      res.on("data", chunk => {
        data += chunk
      })
      res.on("end", () => {
        try {
          if (res.statusCode !== 200) return finish(null)
          const device = JSON.parse(data) as Omit<LocalSendDevice, "ip">
          if (typeof device.alias !== "string" || typeof device.fingerprint !== "string") return finish(null)
          finish({
            ...device,
            protocol: device.protocol || protocol,
            port: device.port || port || 53317,
            ip
          })
        } catch {
          finish(null)
        }
      })
      res.on("error", () => finish(null))
    })

    activeRequests?.add(req)

    req.on("error", () => {
      finish(null)
    })

    req.on("close", () => {
      finish(null)
    })

    req.on("timeout", () => {
      req.destroy()
      finish(null)
    })

    if (isCancelled?.()) {
      req.destroy()
      finish(null)
      return
    }

    req.write(postData)
    req.end()
  })
}

function announce(announceRequest: boolean): void {
  if (!multicastSocket) return
  const message = Buffer.from(JSON.stringify(getLocalDeviceInfo(announceRequest)))
  for (const ip of getLocalIPs()) {
    try {
      multicastSocket.setMulticastInterface(ip)
      multicastSocket.send(message, DEFAULT_PORT, MULTICAST_ADDRESS, () => {})
    } catch {
      /* An interface may not support multicast. */
    }
  }
}

export async function startDiscovery(
  localIdentity: ReceiverIdentity,
  clientCredentials: { key: string; cert: string },
  onError: (error: Error) => void,
  onDevice?: (device: LocalSendDevice) => void
): Promise<() => void> {
  identity = localIdentity
  credentials = clientCredentials
  onDeviceFound = onDevice
  multicastDevices.clear()
  const socket = dgram.createSocket({ type: "udp4", reuseAddr: true })
  multicastSocket = socket
  socket.on("message", (message, remote) => {
    try {
      const device = JSON.parse(message.toString()) as LocalSendDevice & { announce?: boolean }
      if (
        device.fingerprint === identity.fingerprint ||
        typeof device.alias !== "string" ||
        typeof device.fingerprint !== "string" ||
        !device.fingerprint ||
        (device.protocol !== "http" && device.protocol !== "https") ||
        !Number.isInteger(device.port) ||
        device.port < 1 ||
        device.port > 65535
      )
        return
      const { announce: shouldAnnounce, ...info } = device
      const found = { ...info, ip: remote.address }
      multicastDevices.set(device.fingerprint, found)
      onDeviceFound?.(found)
      if (shouldAnnounce === true) announce(false)
    } catch {
      /* Ignore unrelated multicast packets. */
    }
  })
  socket.on("error", onError)
  try {
    await new Promise<void>((resolve, reject) => {
      const fail = (error: Error) => reject(error)
      socket.once("error", fail)
      socket.bind(DEFAULT_PORT, "0.0.0.0", () => {
        socket.off("error", fail)
        for (const ip of getLocalIPs()) {
          try {
            socket.addMembership(MULTICAST_ADDRESS, ip)
          } catch {
            /* Interface may not support multicast. */
          }
        }
        resolve()
      })
    })
  } catch (error) {
    if (multicastSocket === socket) multicastSocket = undefined
    try {
      socket.close()
    } catch {
      /* Socket may not have bound. */
    }
    throw error
  }
  announce(true)
  return () => {
    if (multicastSocket === socket) multicastSocket = undefined
    for (const abort of Array.from(activeScanAborters)) {
      abort()
    }
    socket.close()
    multicastDevices.clear()
    onDeviceFound = undefined
  }
}

export async function scanNetwork(ctx: Context, timeoutMs: number = 5000, api: PublicAPI, options?: ScanOptions): Promise<LocalSendDevice[]> {
  await api.Log(ctx, "Info", "Scanning network for devices...")
  multicastDevices.clear()
  announce(true)

  const useHttpFallback = options?.httpFallback !== false || !multicastSocket
  if (!useHttpFallback) {
    await new Promise(resolve => setTimeout(resolve, timeoutMs))
    const unique = new Map<string, LocalSendDevice>()
    for (const device of Array.from(multicastDevices.values())) unique.set(device.fingerprint || device.ip, device)
    return Array.from(unique.values()).sort((a, b) => a.alias.localeCompare(b.alias) || a.ip.localeCompare(b.ip))
  }

  const localIPs = getLocalIPs()
  const localIPSet = new Set(localIPs)
  const devices: LocalSendDevice[] = []
  const subnets = new Set(localIPs.filter(isScannableLanIP).map(ip => ip.split(".").slice(0, 3).join(".")))
  const targets: string[] = []
  for (const subnet of Array.from(subnets)) {
    for (let i = 1; i <= 254; i++) {
      const targetIP = `${subnet}.${i}`
      if (!localIPSet.has(targetIP)) {
        targets.push(targetIP)
      }
    }
  }

  const activeRequests = new Set<http.ClientRequest>()
  let cancelled = false
  let deadlineTimer: NodeJS.Timeout | undefined
  let resolveDeadline: (() => void) | undefined
  const abortScan = () => {
    if (cancelled) return
    cancelled = true
    if (deadlineTimer) {
      clearTimeout(deadlineTimer)
      deadlineTimer = undefined
    }
    for (const req of Array.from(activeRequests)) {
      req.destroy()
    }
    activeRequests.clear()
    resolveDeadline?.()
    resolveDeadline = undefined
  }
  activeScanAborters.add(abortScan)

  const probeTimeoutMs = Math.max(100, Math.min(MAX_PROBE_TIMEOUT_MS, timeoutMs))
  const httpsAgent = typeof https.Agent === "function" ? new https.Agent({ keepAlive: false, maxSockets: MAX_SCAN_CONCURRENCY, ...credentials, rejectUnauthorized: false }) : undefined
  const httpAgent = typeof http.Agent === "function" ? new http.Agent({ keepAlive: false, maxSockets: MAX_SCAN_CONCURRENCY }) : undefined

  const hasMulticastIP = (ip: string): boolean => {
    for (const device of Array.from(multicastDevices.values())) {
      if (device.ip === ip) return true
    }
    return false
  }

  let nextIndex = 0
  const workerCount = Math.min(MAX_SCAN_CONCURRENCY, targets.length)
  const runWorker = async () => {
    while (!cancelled && nextIndex < targets.length) {
      const targetIP = targets[nextIndex++]
      if (hasMulticastIP(targetIP)) continue
      let device = await registerWithDevice(targetIP, DEFAULT_PORT, "https", probeTimeoutMs, httpsAgent, activeRequests, () => cancelled)
      if (!device && !cancelled && !hasMulticastIP(targetIP)) {
        device = await registerWithDevice(targetIP, DEFAULT_PORT, "http", probeTimeoutMs, httpAgent, activeRequests, () => cancelled)
      }
      if (device) {
        devices.push(device)
        onDeviceFound?.(device)
      }
    }
  }

  try {
    const deadlineWait = new Promise<void>(resolve => {
      resolveDeadline = resolve
      deadlineTimer = setTimeout(() => {
        abortScan()
      }, timeoutMs)
    })
    await Promise.all([deadlineWait, Promise.all(Array.from({ length: workerCount }, () => runWorker()))])
  } finally {
    abortScan()
    activeScanAborters.delete(abortScan)
    httpsAgent?.destroy()
    httpAgent?.destroy()
  }

  const allDevices = [...devices, ...Array.from(multicastDevices.values())]
  const unique = new Map<string, LocalSendDevice>()
  for (const device of allDevices) unique.set(device.fingerprint || device.ip, device)
  return Array.from(unique.values()).sort((a, b) => a.alias.localeCompare(b.alias) || a.ip.localeCompare(b.ip))
}

export async function findDevices(ctx: Context, timeoutMs: number = 3000, api: PublicAPI, options?: ScanOptions): Promise<LocalSendDevice[]> {
  const devices = await scanNetwork(ctx, timeoutMs, api, options)
  await api.Log(ctx, "Info", "Network scan found devices: " + devices.length)
  return devices
}
