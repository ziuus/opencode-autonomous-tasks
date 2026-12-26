import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, stat } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import plugin, { AutonomousTasksPlugin } from "@ziuus/opencode-autonomous-tasks"

assert.equal(plugin, AutonomousTasksPlugin)
const root = await mkdtemp(path.join(os.tmpdir(), "oc-package-fixture-"))
const state = path.join(root, "state.json")
const disabledState = path.join(root, "disabled.json")
const event = id => ({ event: { type: "session.created", properties: { info: { id } } } })
let release
const gate = new Promise(resolve => { release = resolve })
const calls = []
const client = { session: { async promptAsync(payload) {
  const saved = JSON.parse(await readFile(state, "utf8"))
  assert.equal(typeof saved.lastRun, "number")
  calls.push(payload)
  await gate
}}}
const exists = async p => stat(p).then(() => true, e => {
  if (e.code === "ENOENT") return false
  throw e
})
async function until(check) {
  for (let i = 0; i < 250; i++) {
    if (await check()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.fail("mock hook did not finish")
}

try {
  const off = await plugin({ client }, { enabled: false, stateFile: disabledState })
  const ignored = off.event(event("disabled-fixture"))
  assert.ok(ignored instanceof Promise, "V1 event hook returns a Promise")
  await ignored
  assert.equal(await exists(disabledState), false)
  assert.equal(calls.length, 0)

  const hooks = await plugin({ client }, {
    enabled: true, prompt: "SYNTHETIC NO ACTION", stateFile: state,
    noReply: true, cooldownMs: 3600000
  })
  const returned = hooks.event(event("synthetic-packaged-session"))
  assert.ok(returned instanceof Promise, "V1 event hook returns a Promise")
  let timer
  try {
    await Promise.race([
      returned,
      new Promise((_, reject) => { timer = setTimeout(() => reject(Error("event waited for mock provider")), 2000) })
    ])
  } finally { clearTimeout(timer) }

  await until(() => calls.length === 1)
  assert.equal(calls[0].path.id, "synthetic-packaged-session")
  assert.equal(calls[0].body.noReply, true)
  assert.equal(calls[0].body.parts[0].text, "SYNTHETIC NO ACTION")
  assert.equal(await exists(state + ".lock"), true)
  release()
  await until(async () => !(await exists(state + ".lock")))
  assert.equal(calls.length, 1)
  console.log("Packed plugin import, async event contract, disabled hook and isolated mock dispatch passed.")
} finally {
  release()
  await rm(root, { recursive: true, force: true })
}
