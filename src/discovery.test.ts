import { EventEmitter } from "events"
import { Context, PublicAPI } from "@wox-launcher/wox-plugin"
import { scanNetwork, startDiscovery } from "./discovery"
import { ReceiverIdentity } from "./receiver"

let mockInterfaces: Record<string, Array<{ family: string; internal: boolean; address: string }>> = {
  wlan: [{ family: "IPv4", internal: false, address: "192.168.1.10" }]
}
let activeProbeCount = 0
let maxObservedProbeCount = 0
let httpsSuccessHost: string | undefined
const probedHttpsHosts: string[] = []
const probedHttpHosts: string[] = []

jest.mock("uuid", () => ({ v4: () => "local-fingerprint" }))
jest.mock("os", () => ({
  hostname: () => "Computer",
  platform: () => "win32",
  networkInterfaces: () => mockInterfaces
}))
jest.mock("https", () => ({
  request: (options: { hostname: string }, callback: (res: EventEmitter & { statusCode: number }) => void) => {
    activeProbeCount++
    maxObservedProbeCount = Math.max(maxObservedProbeCount, activeProbeCount)
    probedHttpsHosts.push(options.hostname)
    const req = new EventEmitter()
    return Object.assign(req, {
      write: () => {},
      destroy: () => {
        activeProbeCount = Math.max(0, activeProbeCount - 1)
      },
      end: () =>
        setImmediate(() => {
          activeProbeCount = Math.max(0, activeProbeCount - 1)
          if (httpsSuccessHost && options.hostname === httpsSuccessHost) {
            const res = Object.assign(new EventEmitter(), { statusCode: 200 })
            callback(res)
            res.emit("data", JSON.stringify({ alias: "HttpsDevice", fingerprint: "https-device", version: "2.0" }))
            res.emit("end")
            return
          }
          req.emit("error", new Error("unavailable"))
        })
    })
  }
}))
jest.mock("http", () => ({
  request: (options: { hostname: string }, callback: (res: EventEmitter & { statusCode: number }) => void) => {
    activeProbeCount++
    maxObservedProbeCount = Math.max(maxObservedProbeCount, activeProbeCount)
    probedHttpHosts.push(options.hostname)
    const req = new EventEmitter()
    return Object.assign(req, {
      write: () => {},
      destroy: () => {
        activeProbeCount = Math.max(0, activeProbeCount - 1)
      },
      end: () =>
        setImmediate(() => {
          activeProbeCount = Math.max(0, activeProbeCount - 1)
          if (options.hostname !== "192.168.1.20") {
            req.emit("error", new Error("unavailable"))
            return
          }
          const res = Object.assign(new EventEmitter(), { statusCode: 200 })
          callback(res)
          res.emit("data", JSON.stringify({ alias: "Phone", fingerprint: "phone", version: "2.0" }))
          res.emit("end")
        })
    })
  }
}))
jest.mock("dgram", () => ({
  createSocket: () => {
    const socket = new EventEmitter()
    return Object.assign(socket, {
      bind: (_port: number, _address: string, callback: () => void) => setImmediate(callback),
      addMembership: () => {},
      setMulticastInterface: () => {},
      send: () =>
        setImmediate(() => {
          socket.emit("message", Buffer.from(JSON.stringify({ alias: "Tablet", fingerprint: "tablet", protocol: "https", port: 53318 })), { address: "192.168.1.30" })
          socket.emit("message", Buffer.from(JSON.stringify({ alias: "Phone", fingerprint: "phone", protocol: "http", port: 53317 })), { address: "192.168.1.20" })
        }),
      close: () => {}
    })
  }
}))

beforeEach(() => {
  mockInterfaces = { wlan: [{ family: "IPv4", internal: false, address: "192.168.1.10" }] }
  activeProbeCount = 0
  maxObservedProbeCount = 0
  httpsSuccessHost = undefined
  probedHttpsHosts.length = 0
  probedHttpHosts.length = 0
})

it("combines and deduplicates HTTP and multicast discoveries", async () => {
  const api = { Log: jest.fn().mockResolvedValue(undefined) } as unknown as PublicAPI
  const observed = jest.fn()
  const close = await startDiscovery({ fingerprint: "local-fingerprint" } as ReceiverIdentity, { key: "key", cert: "cert" }, () => {}, observed)
  const devices = await scanNetwork({} as Context, 100, api)
  close()
  expect(observed).toHaveBeenCalledWith(expect.objectContaining({ alias: "Tablet", ip: "192.168.1.30" }))
  expect(devices.map(device => [device.alias, device.ip, device.port, device.protocol])).toEqual([
    ["Phone", "192.168.1.20", 53317, "http"],
    ["Tablet", "192.168.1.30", 53318, "https"]
  ])
})

it("bounds probe concurrency, skips HTTP fallback when HTTPS succeeds or disabled, and skips virtual subnets", async () => {
  const api = { Log: jest.fn().mockResolvedValue(undefined) } as unknown as PublicAPI
  mockInterfaces = {
    wlan: [{ family: "IPv4", internal: false, address: "192.168.1.10" }],
    tailscale: [{ family: "IPv4", internal: false, address: "100.100.1.5" }],
    linkLocal: [{ family: "IPv4", internal: false, address: "169.254.10.20" }]
  }
  httpsSuccessHost = "192.168.1.40"

  const close = await startDiscovery({ fingerprint: "local-fingerprint" } as ReceiverIdentity, { key: "key", cert: "cert" }, () => {})
  await scanNetwork({} as Context, 150, api)

  expect(maxObservedProbeCount).toBeGreaterThan(0)
  expect(maxObservedProbeCount).toBeLessThanOrEqual(24)
  expect(probedHttpsHosts).not.toContain("100.100.1.1")
  expect(probedHttpsHosts).not.toContain("169.254.10.1")
  expect(probedHttpsHosts).toContain("192.168.1.40")
  expect(probedHttpHosts).not.toContain("192.168.1.40")

  probedHttpsHosts.length = 0
  probedHttpHosts.length = 0
  const multicastOnlyDevices = await scanNetwork({} as Context, 50, api, { httpFallback: false })
  close()

  expect(probedHttpsHosts).toHaveLength(0)
  expect(probedHttpHosts).toHaveLength(0)
  expect(multicastOnlyDevices.map(d => d.alias)).toEqual(["Phone", "Tablet"])
})
