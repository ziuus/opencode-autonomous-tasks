import { mkdir, readFile, writeFile } from "node:fs/promises"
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
const inFlight = new Set<string>()
const log = (message: string) => console.error("[opencode-autonomous-tasks]", message)

const AutonomousTasksPlugin: Plugin = async ({ client }, rawOptions) => {
  const options = normalizeOptions(rawOptions)

  return {
    event: async ({ event }) => {
      if (!options.enabled) return
      if (event.type !== "session.created") return

      const sessionID = getSessionID(event)
      if (!sessionID || inFlight.has(options.stateFile)) return
      inFlight.add(options.stateFile)

      void (async () => {
        const lastRun = await readLastRun(options.stateFile)
        const now = Date.now()
        if (lastRun !== null && now - lastRun < options.cooldownMs) return

        // Reserve before dispatch: a transport failure does not prove that the
        // host failed to receive the request, so don't automatically repeat it.
        await mkdir(path.dirname(options.stateFile), { recursive: true })
        await writeFile(options.stateFile, JSON.stringify({ lastRun: now }), { mode: 0o600 })

        try {
          const result = await client.session.promptAsync({
            path: { id: sessionID },
            body: {
              noReply: options.noReply,
              parts: [{ type: "text", text: options.prompt }],
            },
          })
          if (result?.error !== undefined || (result?.response && !result.response.ok)) {
            log("Session prompt was rejected; cooldown retained.")
          }
        } catch {
          log("Session prompt delivery could not be confirmed; cooldown retained.")
        }
      })().catch(() => {
        log("Could not read or reserve startup cooldown state; no prompt sent.")
      }).finally(() => {
        inFlight.delete(options.stateFile)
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

async function readLastRun(filePath: string): Promise<number | null> {
  let raw: string
  try {
    raw = await readFile(filePath, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
    throw error
  }

  const value: unknown = JSON.parse(raw)
  if (!value || typeof value !== "object" || !("lastRun" in value) ||
      typeof value.lastRun !== "number" || !Number.isSafeInteger(value.lastRun) || value.lastRun < 0) {
    throw new Error("Invalid cooldown state")
  }
  return value.lastRun
}

export default AutonomousTasksPlugin
export { AutonomousTasksPlugin }
