import { mkdir } from "node:fs/promises"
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
    event: ({ event }) => {
      if (!options.enabled) return
      if (event.type !== "session.created") return

      const sessionID = getSessionID(event)
      if (!sessionID) return

      void (async () => {
        const lastRun = await readLastRun(options.stateFile)
        if (Date.now() - lastRun < options.cooldownMs) return

        await mkdir(path.dirname(options.stateFile), { recursive: true })
        await Bun.write(options.stateFile, JSON.stringify({ lastRun: Date.now() }))
        await client.session.promptAsync({
          path: { id: sessionID },
          body: {
            noReply: options.noReply,
            parts: [{ type: "text", text: options.prompt }],
          },
        })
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
    stateFile: expandHome(typeof options.stateFile === "string" && options.stateFile.trim() ? options.stateFile : path.join(os.homedir(), ".config", "opencode", "autonomous-tasks.json")),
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

async function readLastRun(filePath: string) {
  const file = Bun.file(filePath)
  if (!(await file.exists())) return 0

  const value = await file.json().catch(() => null)
  if (!value || typeof value !== "object") return 0
  if (!("lastRun" in value) || typeof value.lastRun !== "number") return 0
  return value.lastRun
}

export default AutonomousTasksPlugin
export { AutonomousTasksPlugin }
