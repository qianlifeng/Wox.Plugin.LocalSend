import { Context, PublicAPI, Query, Result } from "@wox-launcher/wox-plugin"
import { randomUUID } from "crypto"

// RemoveResult is available in the plugin's minimum Wox version (2.5.0).
type ResultAPI = PublicAPI & {
  RemoveResult(ctx: Context, option: { ResultId: string }): Promise<{ Success: boolean }>
}

export interface ResultRow {
  key: string
  version: string
  render(id: string): Result
}

export class VisibleResults {
  private rows = new Map<string, { id: string; version: string }>()
  private pending = Promise.resolve()
  private paused = false
  private closed = false

  constructor(
    private api: PublicAPI,
    private ctx: Context,
    private query: Query,
    readonly kind: "devices" | "history",
    private read: () => ResultRow[]
  ) {}

  initial(): Result[] {
    return this.read().map(row => {
      const id = randomUUID()
      this.rows.set(row.key, { id, version: row.version })
      return row.render(id)
    })
  }

  close() {
    this.closed = true
  }

  // Preserve transfer progress until the user asks to show devices again.
  pauseForTransfer(id: string) {
    const row = Array.from(this.rows.values()).find(row => row.id === id)
    if (row) {
      this.paused = true
      row.version = ""
    }
  }

  resume() {
    this.paused = false
  }

  sync(): Promise<void> {
    this.pending = this.pending.then(() => this.apply()).catch(error => this.api.Log(this.ctx, "Error", `Updating LocalSend results failed: ${error}`))
    return this.pending
  }

  private async apply() {
    if (this.closed || this.paused) return
    const desired = this.read()
    const additions: Array<{ row: ResultRow; id: string }> = []
    for (const row of desired) {
      if (this.closed || this.paused) return
      const existing = this.rows.get(row.key)
      if (existing?.version === row.version) continue
      // The first discovered device takes over the scanning/no-devices row.
      const placeholder = this.kind === "devices" && !existing ? this.rows.get("") : undefined
      const id = existing?.id ?? placeholder?.id
      if (!id) {
        additions.push({ row, id: randomUUID() })
        continue
      }
      const result = row.render(id)
      if (!(await this.api.UpdateResult(this.ctx, { ...result, Id: id, Actions: result.Actions ?? [], Tails: result.Tails ?? [] }))) return
      if (placeholder) this.rows.delete("")
      this.rows.set(row.key, { id, version: row.version })
    }
    if (this.closed || this.paused) return
    if (additions.length) {
      const results = additions.map(({ row, id }) => row.render(id))
      if (!(await this.api.PushResults(this.ctx, this.query, results))) return
      for (const { row, id } of additions) this.rows.set(row.key, { id, version: row.version })
    }
    const keys = new Set(desired.map(row => row.key))
    for (const [key, { id }] of Array.from(this.rows)) {
      if (this.closed || this.paused) return
      if (!keys.has(key) && (await (this.api as ResultAPI).RemoveResult(this.ctx, { ResultId: id })).Success) this.rows.delete(key)
    }
  }
}
