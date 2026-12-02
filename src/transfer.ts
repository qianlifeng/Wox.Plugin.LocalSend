import * as https from "https"
import * as http from "http"
import * as fs from "fs"
import * as path from "path"
import * as crypto from "crypto"
import { LocalSendDevice } from "./discovery"
import { ReceiverIdentity } from "./receiver"

// File information
export interface FileInfo {
  id: string
  fileName: string
  size: number
  fileType: string
  sha256?: string
  preview?: string
  metadata?: {
    modified?: string
    accessed?: string
  }
}

// Transfer session
export interface TransferSession {
  sessionId: string
  files: { [fileId: string]: string } // fileId -> token mapping
}

type TransferFile = { info: FileInfo; readContent: () => Buffer }
type TransferProgress = (currentIndex: number, totalCount: number, fileName: string) => void | Promise<void>
type TransferError = (error: Error, fileName: string) => void | Promise<void>

let senderInfo: ReceiverIdentity
let senderCredentials: { key: string; cert: string }
let senderHttpsAgent: https.Agent | undefined

export function configureSender(identity: ReceiverIdentity, credentials: { key: string; cert: string }): void {
  senderInfo = identity
  senderCredentials = credentials
  senderHttpsAgent?.destroy()
  senderHttpsAgent = typeof https.Agent === "function" ? new https.Agent({ keepAlive: false, ...credentials, rejectUnauthorized: false }) : undefined
}

// Get MIME type
function getMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase()
  const mimeTypes: { [key: string]: string } = {
    ".txt": "text/plain",
    ".html": "text/html",
    ".css": "text/css",
    ".js": "application/javascript",
    ".json": "application/json",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".svg": "image/svg+xml",
    ".pdf": "application/pdf",
    ".zip": "application/zip",
    ".mp3": "audio/mpeg",
    ".mp4": "video/mp4",
    ".doc": "application/msword",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".xls": "application/vnd.ms-excel",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
  }
  return mimeTypes[ext] || "application/octet-stream"
}

// Calculate file SHA256
async function calculateSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256")
    const stream = fs.createReadStream(filePath)
    stream.on("data", data => hash.update(data))
    stream.on("end", () => resolve(hash.digest("hex")))
    stream.on("error", reject)
  })
}

// Generate unique ID
function generateId(): string {
  return crypto.randomUUID()
}

// Create FileInfo from file path
export async function createFileInfo(filePath: string): Promise<FileInfo> {
  const stats = fs.statSync(filePath)
  const fileName = path.basename(filePath)
  const sha256 = await calculateSha256(filePath)

  return {
    id: generateId(),
    fileName,
    size: stats.size,
    fileType: getMimeType(filePath),
    sha256,
    metadata: {
      modified: stats.mtime.toISOString(),
      accessed: stats.atime.toISOString()
    }
  }
}

// HTTP request utility
function makeRequest(
  device: LocalSendDevice,
  requestPath: string,
  method: string,
  body?: string | Buffer,
  contentType?: string,
  timeout: number = 30000
): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve, reject) => {
    const headers: http.OutgoingHttpHeaders = {
      "Content-Type": contentType || "application/json"
    }

    if (body) {
      headers["Content-Length"] = Buffer.byteLength(body)
    }

    const options: https.RequestOptions = {
      hostname: device.ip,
      port: device.port || 53317,
      path: requestPath,
      method,
      headers,
      ...(device.protocol === "https" ? (senderHttpsAgent ? { agent: senderHttpsAgent } : { ...senderCredentials, rejectUnauthorized: false }) : {}),
      timeout: timeout
    }

    const client = device.protocol === "https" ? https : http
    const req = client.request(options, res => {
      let data = ""
      res.on("data", chunk => {
        data += chunk
      })
      res.on("end", () => {
        resolve({ statusCode: res.statusCode || 0, body: data })
      })
    })

    req.on("error", reject)
    req.on("timeout", () => {
      req.destroy()
      reject(new Error("i18n:error_timeout"))
    })

    if (body) {
      req.write(body)
    }
    req.end()
  })
}

// Prepare upload (send metadata)
export async function prepareUpload(device: LocalSendDevice, files: FileInfo[]): Promise<TransferSession> {
  const filesMap: { [id: string]: FileInfo } = {}
  for (const file of files) {
    filesMap[file.id] = file
  }

  const requestBody = {
    info: senderInfo,
    files: filesMap
  }

  // Use longer timeout (60s) to allow user to accept/reject on receiving device
  const response = await makeRequest(device, "/api/localsend/v2/prepare-upload", "POST", JSON.stringify(requestBody), "application/json", 60000)

  if (response.statusCode === 204) {
    // The receiver completed the transfer from metadata alone.
    return { sessionId: "", files: {} }
  }

  if (response.statusCode !== 200) {
    let errorMsg = "i18n:error_rejected"
    switch (response.statusCode) {
      case 400:
        errorMsg = "i18n:error_invalid"
        break
      case 401:
        errorMsg = "i18n:error_pin"
        break
      case 403:
        errorMsg = "i18n:error_refused"
        break
      case 409:
        errorMsg = "i18n:error_busy"
        break
      case 429:
        errorMsg = "i18n:error_too_many"
        break
      case 500:
        errorMsg = "i18n:error_receiver"
        break
    }
    throw new Error(errorMsg)
  }

  return JSON.parse(response.body) as TransferSession
}

// Upload the bytes requested by the receiver after accepting the metadata.
async function uploadFile(device: LocalSendDevice, session: TransferSession, file: TransferFile): Promise<void> {
  const token = session.files[file.info.id]
  if (!token) {
    throw new Error(`No token for file: ${file.info.fileName}`)
  }

  const queryParams = `sessionId=${encodeURIComponent(session.sessionId)}&fileId=${encodeURIComponent(file.info.id)}&token=${encodeURIComponent(token)}`
  const uploadPath = `/api/localsend/v2/upload?${queryParams}`

  const response = await makeRequest(device, uploadPath, "POST", file.readContent(), "application/octet-stream")

  if (response.statusCode !== 200 && response.statusCode !== 204) {
    throw new Error(`Upload failed with status ${response.statusCode}: ${response.body}`)
  }
}

// Cancel transfer
export async function cancelTransfer(device: LocalSendDevice, sessionId: string): Promise<void> {
  const path = `/api/localsend/v2/cancel?sessionId=${encodeURIComponent(sessionId)}`
  await makeRequest(device, path, "POST")
}

// High-level API: Send files to device
export async function sendFiles(device: LocalSendDevice, filePaths: string[], onProgress?: TransferProgress, onError?: TransferError): Promise<boolean> {
  const files: TransferFile[] = []

  for (const filePath of filePaths) {
    if (!fs.existsSync(filePath)) {
      throw new Error(`i18n:error_file_not_found: ${filePath}`)
    }
    const info = await createFileInfo(filePath)
    files.push({ info, readContent: () => fs.readFileSync(filePath) })
  }
  return sendPreparedFiles(device, files, onProgress, onError)
}

// Text-aware receivers can accept a message from the preview in prepare-upload.
// Longer messages follow the LocalSend CLI's 64 KiB threshold and upload as UTF-8 files.
export function sendText(device: LocalSendDevice, text: string, onProgress?: TransferProgress, onError?: TransferError): Promise<boolean> {
  const bytes = Buffer.from(text, "utf8")
  const info: FileInfo = {
    id: generateId(),
    fileName: "message.txt",
    fileType: "text/plain",
    size: bytes.length,
    sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
    preview: bytes.length <= 64 * 1024 ? text : undefined
  }
  return sendPreparedFiles(device, [{ info, readContent: () => bytes }], onProgress, onError)
}

// Run the same preparation and upload for file paths and in-memory text.
async function sendPreparedFiles(device: LocalSendDevice, files: TransferFile[], onProgress?: TransferProgress, onError?: TransferError): Promise<boolean> {
  let session: TransferSession
  try {
    session = await prepareUpload(
      device,
      files.map(file => file.info)
    )
  } catch (error) {
    if (onError) {
      await onError(error instanceof Error ? error : new Error(String(error)), "")
      return false
    }
    throw error
  }

  if (!session.sessionId) {
    // No transfer needed
    return true
  }

  // Upload each file
  let completed = 0
  for (const file of files) {
    if (onProgress) {
      await onProgress(completed, files.length, file.info.fileName)
    }

    try {
      await uploadFile(device, session, file)
    } catch (error) {
      if (onError) {
        await onError(error instanceof Error ? error : new Error(String(error)), file.info.fileName)
        return false
      }
      throw error
    }

    completed++
  }

  return true
}
