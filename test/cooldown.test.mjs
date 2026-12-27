import assert from "node:assert/strict"
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { test } from "node:test"
import { pathToFileURL } from "node:url"

const entry = process.env.PLUGIN_ENTRYPOINT
  ? pathToFileURL(path.resolve(process.env.PLUGIN_ENTRYPOINT)).href
  : new URL("../dist/index.js", import.meta.url).href
const { default: plugin } = await import(entry)
const ok = () => ({ data: undefined, response: { ok: true, status: 204 } })
const event = (id, type = "session.created") => ({ event: { type, properties: { info: { id } } } })
const secret = "example-fake-error-detail-not-for-logs"

async function settle(predicate) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return
    await delay(3)
  }
}

async function setup(t, { respond = ok, twoReaders = false } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "startup-task-test-"))
  const stateFile = path.join(dir, "attempt.json")
  const logs = []
  const calls = []
  const oldError = console.error
  const oldFetch = globalThis.fetch
  const oldBun = globalThis.Bun
  console.error = (...args) => logs.push(args.map(String).join(" "))
  globalThis.fetch = () => { throw new Error("Test cannot make outbound requests") }

  // Only the unmodified Bun-specific baseline uses this adapter. Delaying
  // its first two concurrent reads makes the previous race deterministic.
  let reads = 0
  let unblock
  const bothReads = new Promise((resolve) => { unblock = resolve })
  globalThis.Bun = {
    file(file) {
      assert.equal(path.resolve(file), stateFile)
      return {
        async exists() {
          if (twoReaders && reads++ < 2) {
            if (reads === 2) unblock()
            await bothReads
            return false
          }
          try { await access(file); return true } catch { return false }
        },
        async json() { return JSON.parse(await readFile(file, "utf8")) },
      }
    },
    async write(file, value) {
      assert.equal(path.resolve(file), stateFile)
      await writeFile(file, value)
    },
  }
  const client = { session: { async promptAsync(input) {
    calls.push(input)
    return respond(input)
  } } }
  t.after(async () => {
    console.error = oldError
    globalThis.fetch = oldFetch
    if (oldBun === undefined) delete globalThis.Bun
    else globalThis.Bun = oldBun
    await rm(dir, { recursive: true, force: true })
  })
  const make = (opts = {}) => plugin({ client }, { stateFile, prompt: "Synthetic test only", ...opts })
  return { stateFile, calls, logs, make }
}

test("only one event uses the same cooldown when two plugin instances overlap", async (t) => {
  const { stateFile, calls, make } = await setup(t, { twoReaders: true })
  const a = await make()
  const h = await make({ stateFile: path.dirname(stateFile) + "/./" + path.basename(stateFile) })
  assert.equal(await a.event(event("first")), undefined)
  h.event(event("second"))
  await settle(() => calls.length >= 1)
  await delay(40)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].path.id, "first")
  assert.equal(JSON.parse(await readFile(stateFile, "utf8")).lastRun > 0, true)
})

test("reports a resolved rejection without leaking its body or retrying", async (t) => {
  const { stateFile, calls, logs, make } = await setup(t, {
    respond: () => ({ error: secret, response: { ok: false, status: 400 } }),
  })
  const h = await make()
  h.event(event("rejected"))
  await settle(() => calls.length >= 1)
  await delay(10)
  h.event(event("same-cooldown"))
  await delay(35)
  assert.equal(calls.length, 1)
  assert.ok(Number.isSafeInteger(JSON.parse(await readFile(stateFile, "utf8")).lastRun))
  assert.equal(logs.length, 1)
  assert.match(logs[0], /rejected; cooldown retained/)
  assert.ok(!logs[0].includes(secret))
})

test("unknown delivery retains cooldown without logging sensitive error details", async (t) => {
  const { calls, logs, make } = await setup(t, { respond: () => { throw Error(secret) } })
  const h = await make()
  h.event(event("ambiguous"))
  await settle(() => logs.length > 0)
  h.event(event("do-not-repeat"))
  await delay(35)
  assert.equal(calls.length, 1)
  assert.match(logs.join("\n"), /delivery could not be confirmed; cooldown retained/)
  assert.ok(!logs.join("\n").includes(secret))
})

test("corrupt cooldown state fails closed without overwriting it", async (t) => {
  const { stateFile, calls, logs, make } = await setup(t)
  await writeFile(stateFile, "{bad-json")
  const h = await make()
  h.event(event("corrupt"))
  await settle(() => logs.length + calls.length > 0)
  assert.equal(calls.length, 0)
  assert.match(logs.join("\n"), /cooldown state; no prompt sent/)
  assert.equal(await readFile(stateFile, "utf8"), "{bad-json")
})

test("writable empty state dispatches explicit payload and rate-limits later event", async (t) => {
  const { calls, logs, make } = await setup(t)
  const h = await make({ noReply: true })
  h.event(event("valid"))
  await settle(() => calls.length >= 1)
  assert.deepEqual(calls, [{ path: { id: "valid" }, body: {
    noReply: true, parts: [{ type: "text", text: "Synthetic test only" }],
  } }])
  h.event(event("later"))
  await delay(35)
  assert.equal(calls.length, 1)
  assert.deepEqual(logs, [])
})

test("disabled, unrelated and missing-ID events do not dispatch", async (t) => {
  const { calls, make } = await setup(t)
  const off = await make({ enabled: false })
  const on = await make()
  off.event(event("disabled"))
  on.event(event("not-a-create", "session.updated"))
  on.event(event(""))
  await delay(35)
  assert.deepEqual(calls, [])
})

test("cooldown zero permits sequential attempts after in-flight clears", async (t) => {
  const { calls, make } = await setup(t)
  const h = await make({ cooldownMs: 0 })
  h.event(event("one"))
  await settle(() => calls.length === 1)
  await delay(15) // Let the completed fake dispatch release its in-flight gate.
  h.event(event("two"))
  await settle(() => calls.length === 2)
  assert.deepEqual(calls.map(({ path }) => path.id), ["one", "two"])
})

test("runtime event hook returns before a slow fake dispatch, without starting a second", async (t) => {
  let release
  const pending = new Promise((resolve) => { release = resolve })
  const { calls, make } = await setup(t, { respond: () => pending })
  const h = await make({ cooldownMs: 0 })
  try {
    const completed = await Promise.race([
      Promise.resolve(h.event(event("slow"))).then(() => true),
      delay(750, false, { ref: false }),
    ])
    assert.equal(completed, true)
    await settle(() => calls.length >= 1)
    h.event(event("overlap"))
    await delay(40)
    assert.deepEqual(calls.map(({ path }) => path.id), ["slow"])
  } finally {
    release(ok())
    await delay(10)
  }
})

test("unreadable state path cannot result in a fake prompt", async (t) => {
  const { stateFile, calls, logs, make } = await setup(t)
  await mkdir(stateFile)
  const h = await make()
  h.event(event("unreadable"))
  await settle(() => logs.length > 0)
  assert.deepEqual(calls, [])
  assert.match(logs.join("\n"), /cooldown state; no prompt sent/)
})
