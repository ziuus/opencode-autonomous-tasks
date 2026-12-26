import { mkdir, lstat, open, rename, unlink } from "node:fs/promises"
import { constants } from "node:fs"
import { randomUUID } from "node:crypto"
import os from "node:os"
import path from "node:path"
import type { Plugin } from "@opencode-ai/plugin"

type Options = {
  enabled?: unknown
  prompt?: unknown
  cooldownMs?: unknown
  stateFile?: unknown
  noReply?: unknown
}

const defaultPrompt = "Review the current workspace and tell me if there are any autonomous follow-up tasks I should know about."

const AutonomousTasksPlugin: Plugin = async ({ client }, rawOptions) => {
  const options = normalizeOptions(rawOptions)

  return {
    event: async ({ event }) => {
      if (!options.enabled) return
      if (event.type !== "session.created") return

      const sessionID = getSessionID(event)
      if (!sessionID) return

      void (async () => {
        await mkdir(path.dirname(options.stateFile), { recursive: true })
        const lockPath = options.stateFile + ".lock"
        let lock
        try {
          lock = await open(lockPath, "wx", 0o600)
        } catch (error) {
          // Someone else holds the claim. Never delete a lock we did not acquire.
          if (errorCode(error) === "EEXIST") return
          throw error
        }
        try {
          const lastRun = await readLastRun(options.stateFile)
          if (lastRun !== null && Date.now() - lastRun < options.cooldownMs) return

          // Reserve the attempt before calling the client. A lost/failed response
          // does not prove no prompt was accepted; do not retry blindly.
          await writeLastRun(options.stateFile, Date.now())
          await client.session.promptAsync({
            path: { id: sessionID },
            body: {
              noReply: options.noReply,
              parts: [{ type: "text", text: options.prompt }],
            },
          })
        } finally {
          await lock.close()
          await unlink(lockPath)
        }
      })().catch((error) => {
        console.error("[opencode-autonomous-tasks]", error)
      })
    },
  }
}

function normalizeOptions(rawOptions?: Record<string, unknown>) {
  const options = (rawOptions ?? {}) as Options
  return {
    enabled: options.enabled !== false,
    prompt: typeof options.prompt === "string" && options.prompt.trim() ? options.prompt : defaultPrompt,
    cooldownMs: typeof options.cooldownMs === "number" && Number.isFinite(options.cooldownMs) && options.cooldownMs >= 0 ? options.cooldownMs : 60 * 60 * 1000,
    stateFile: path.resolve(expandHome(typeof options.stateFile === "string" && options.stateFile.trim() ? options.stateFile : path.join(os.homedir(), ".config", "opencode", "autonomous-tasks.json"))),
    noReply: options.noReply === true,
  }
}

function expandHome(input: string) {
  if (input === "~") return os.homedir()
  if (input.startsWith("~/")) return path.join(os.homedir(), input.slice(2))
  return input
}

function getSessionID(event: { properties?: Record<string, unknown> }) {
  const info = event.properties?.info
  if (info && typeof info === "object" && "id" in info && typeof info.id === "string") return info.id
  if (typeof event.properties?.id === "string") return event.properties.id
  return null
}

function errorCode(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined
}

async function readLastRun(filePath: string): Promise<number | null> {
  // Reject nonregular paths before opening them. The second check guards
  // ordinary replacement races, not an actively hostile directory.
  try {
    const metadata = await lstat(filePath)
    if (!metadata.isFile()) throw new Error("Cooldown state must be a regular file, not a symlink or other file type; inspect it before enabling tasks.")
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null
    throw error
  }
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
  const file = await open(filePath, flags)
  try {
    if (!(await file.stat()).isFile()) throw new Error("Cooldown state changed to a nonregular file; inspect it before enabling tasks.")
    // Bounded read: an unrelated or damaged oversized file is not startup state.
    const buffer = Buffer.alloc(4097)
    let total = 0
    while (total < buffer.length) {
      const { bytesRead } = await file.read(buffer, total, buffer.length - total, total)
      if (bytesRead === 0) break
      total += bytesRead
    }
    if (total > 4096) throw new Error("Cooldown state exceeds 4096 bytes; inspect it before enabling tasks.")
    let value: unknown
    try {
      value = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, total)))
    } catch {
      throw new Error("Invalid UTF-8 or JSON in cooldown state; inspect it before enabling tasks.")
    }
    if (!value || typeof value !== "object" || Array.isArray(value)
      || !("lastRun" in value) || typeof value.lastRun !== "number"
      || !Number.isSafeInteger(value.lastRun) || value.lastRun < 0) {
      throw new Error("Invalid cooldown state timestamp; inspect it before enabling tasks.")
    }
    return value.lastRun
  } finally {
    await file.close()
  }
}

// Publish complete JSON before dispatch, in the same directory. The exclusive
// claim prevents cooperating instances from racing this replacement.
async function writeLastRun(filePath: string, lastRun: number) {
  const temporary = filePath + "." + randomUUID() + ".tmp"
  const file = await open(temporary, "wx", 0o600)
  try {
    try {
      await file.writeFile(JSON.stringify({ lastRun }), "utf8")
    } finally {
      await file.close()
    }
    await rename(temporary, filePath)
  } finally {
    // Remove only the file created by this invocation, if it still exists.
    await unlink(temporary).catch((error: unknown) => {
      if (errorCode(error) !== "ENOENT") throw error
    })
  }
}

export default AutonomousTasksPlugin
export { AutonomousTasksPlugin }
