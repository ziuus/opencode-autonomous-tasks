import assert from "node:assert/strict"
import { mock, test } from "node:test"
import * as fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

let failRenameFor = null
let nonregularMetadataFor = null
let nonregularOpenCalls = 0
let nonregularAfterOpenFor = null
let afterOpenReads = 0
let afterOpenClosed = false
mock.module("node:fs/promises", {
  namedExports: {
    mkdir: fs.mkdir, unlink: fs.unlink,
    lstat: async (p) => p === nonregularMetadataFor ? {isFile:()=>false} : fs.lstat(p),
    open: async (p,...args) => {
      if (p === nonregularMetadataFor) { nonregularOpenCalls++; throw Error("unexpected nonregular state open") }
      if (p === nonregularAfterOpenFor) return {
        async stat(){return {isFile:()=>false}},
        async read(){afterOpenReads++;throw Error("unexpected read after metadata change")},
        async close(){afterOpenClosed=true},
      }
      return fs.open(p,...args)
    },
    rename: async (from, to) => {
      if (to === failRenameFor) throw new Error("synthetic rename failure")
      return fs.rename(from, to)
    },
  },
})
const { default: plugin } = await import("../src/index.ts")
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const exists = p => fs.stat(p).then(() => true, e => { if (e.code === "ENOENT") return false; throw e })
async function until(check) {
  for (let i=0; i<250; i++) {
    if (await check()) return
    await sleep(10)
  }
  assert.fail("mock startup hook did not finish")
}
const event = id => ({ event:{type:"session.created",properties:{info:{id}}} })
async function setup(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),"oc-synthetic-"))
  const old = console.error
  const errors = []
  console.error = (...args) => errors.push(args.map(String).join(" "))
  try { await fn(dir, errors) } finally {
    await fs.rm(dir, {recursive:true,force:true})
    console.error = old
    failRenameFor = null
    nonregularMetadataFor = null
    nonregularOpenCalls = 0
    nonregularAfterOpenFor = null
    afterOpenReads = 0
    afterOpenClosed = false
  }
}
async function hook(stateFile, calls, extra={}, clientFailure=false) {
  return plugin({client:{session:{async promptAsync(payload) {
    // Actual state must already be committed before the mocked submission.
    assert.equal(typeof JSON.parse(await fs.readFile(stateFile,"utf8")).lastRun,"number")
    calls.push(payload)
    if (clientFailure) throw new Error("synthetic client failure")
  }}}},{enabled:true,stateFile,prompt:"SYNTHETIC NO ACTION",cooldownMs:3600000,...extra})
}
test("parallel sessions sharing explicit path submit exactly once; later cooldown skips", async()=>setup(async(dir,errors)=>{
  const p=path.join(dir,"state.json"), calls=[]
  const a=await hook(p,calls,{noReply:true}), b=await hook(p,calls,{noReply:true})
  a.event(event("synthetic-project-a"))
  b.event(event("synthetic-project-b"))
  await until(async()=>calls.length===1 && !(await exists(p+".lock")))
  a.event(event("synthetic-later"))
  await sleep(100)
  assert.equal(calls.length,1)
  assert.equal(calls[0].body.noReply,true)
  assert.equal(calls[0].body.parts[0].text,"SYNTHETIC NO ACTION")
  assert.equal(errors.length,0)
}))
test("different explicitly configured state paths remain independent", async()=>setup(async(dir,errors)=>{
  const p=path.join(dir,"a.json"), q=path.join(dir,"b.json"), a=[],b=[]
  const h1=await hook(p,a),h2=await hook(q,b)
  h1.event(event("synthetic-a"));h2.event(event("synthetic-b"))
  await until(async()=>a.length===1&&b.length===1&&!(await exists(p+".lock"))&&!(await exists(q+".lock")))
  assert.equal(errors.length,0)
}))
test("pre-existing lock is not removed or overwritten by non-owner", async()=>setup(async(dir,errors)=>{
  const p=path.join(dir,"state.json"), l=p+".lock", calls=[]
  await fs.writeFile(l,"synthetic-other-owner")
  ;(await hook(p,calls)).event(event("blocked"))
  await sleep(120)
  assert.equal(calls.length,0)
  assert.equal(await fs.readFile(l,"utf8"),"synthetic-other-owner")
  assert.equal(await exists(p),false)
  assert.equal(errors.length,0)
}))
test("invalid JSON, invalid timestamp, nonobject, oversized state remain byte-identical", async()=>setup(async(dir,errors)=>{
  const p=path.join(dir,"state.json"), calls=[]
  const forms=["{bad","null","[]",'{"lastRun":"x"}','{"lastRun":-1}','{"lastRun":0.5}','{"lastRun":1e999}',' '.repeat(4097)]
  const h=await hook(p,calls)
  for(const [i,form] of forms.entries()){
    await fs.writeFile(p,form)
    h.event(event("bad-"+i))
    await until(async()=>errors.length===i+1 && !(await exists(p+".lock")))
    assert.equal(await fs.readFile(p,"utf8"),form)
  }
  assert.equal(calls.length,0)
}))
test("failed atomic publish does not submit and retains old state; owned temp/lock cleaned",async()=>setup(async(dir,errors)=>{
  const p=path.join(dir,"state.json"), calls=[]
  const old='{"lastRun":0}'
  await fs.writeFile(p,old)
  failRenameFor=p
  ;(await hook(p,calls)).event(event("write-failure"))
  await until(async()=>errors.length===1 && !(await exists(p+".lock")))
  assert.match(errors[0],/synthetic rename failure/)
  assert.equal(await fs.readFile(p,"utf8"),old)
  assert.equal(calls.length,0)
  assert.deepEqual(await fs.readdir(dir),["state.json"])
}))
test("mocked client failure preserves attempted timestamp and blocks immediate retry",async()=>setup(async(dir,errors)=>{
  const p=path.join(dir,"state.json"), calls=[]
  const h=await hook(p,calls,{},true)
  h.event(event("client-failure"))
  await until(async()=>errors.length===1 && !(await exists(p+".lock")))
  const saved=await fs.readFile(p,"utf8")
  assert.equal(calls.length,1)
  h.event(event("retry"))
  await sleep(100)
  assert.equal(calls.length,1)
  assert.equal(await fs.readFile(p,"utf8"),saved)
}))
test("disabled and unrelated events never create state",async()=>setup(async(dir,errors)=>{
  const p=path.join(dir,"state.json"), calls=[]
  const h=await hook(p,calls,{enabled:false})
  h.event(event("disabled"))
  const h2=await hook(p,calls)
  h2.event({event:{type:"session.updated",properties:{id:"other"}}})
  h2.event({event:{type:"session.created",properties:{}}})
  await sleep(100)
  assert.equal(calls.length,0);assert.deepEqual(await fs.readdir(dir),[]);assert.equal(errors.length,0)
}))

test("two independent processes sharing state claim submit only one mocked attempt",async()=>setup(async(dir)=>{
  const {fork}=await import("node:child_process")
  const {fileURLToPath}=await import("node:url")
  const p=path.join(dir,"state.json"), submitted=[]
  const children=[]
  try {
    for(const id of ["synthetic-process-a","synthetic-process-b"]){
      const child=fork(fileURLToPath(new URL("./claim-child.mjs",import.meta.url)),[p,id],{
        execArgv:["--experimental-strip-types"],silent:true,env:{}
      })
      children.push({child,ready:false,done:null})
      const entry=children.at(-1)
      entry.done=new Promise((resolve,reject)=>{
        child.once("error",reject)
        child.once("exit",code=>code===0?resolve():reject(Error("child exit "+code)))
      })
      child.on("message",m=>{if(m.ready)entry.ready=true;if(m.submitted)submitted.push(m.submitted)})
    }
    await until(()=>children.every(x=>x.ready))
    for(const {child} of children)child.send("go")
    await Promise.all(children.map(x=>x.done))
    assert.equal(submitted.length,1)
    assert.equal(typeof JSON.parse(await fs.readFile(p,"utf8")).lastRun,"number")
    assert.deepEqual(await fs.readdir(dir),["state.json"])
  }finally{for(const {child} of children)if(child.exitCode===null)child.kill()}
}))

test("unreadable state path cannot dispatch or be replaced",async()=>setup(async(dir,errors)=>{
  const p=path.join(dir,"state.json"), calls=[]
  await fs.mkdir(p)
  ;(await hook(p,calls)).event(event("directory-state"))
  await until(async()=>errors.length===1 && !(await exists(p+".lock")))
  assert.equal(calls.length,0)
  assert.equal((await fs.stat(p)).isDirectory(),true)
}))

test("local POSIX claim and replacement state use restrictive permissions", {skip:process.platform === "win32"}, async()=>setup(async(dir,errors)=>{
  const p=path.join(dir,"state.json"), calls=[]
  await fs.writeFile(p,'{"lastRun":0}',{mode:0o644})
  await fs.chmod(p,0o644)
  const h=await plugin({client:{session:{async promptAsync(){
    assert.equal((await fs.stat(p+".lock")).mode & 0o777,0o600)
    assert.equal((await fs.stat(p)).mode & 0o777,0o600)
    calls.push(1)
  }}}},{enabled:true,stateFile:p,prompt:"SYNTHETIC NO ACTION",cooldownMs:3600000})
  h.event(event("mode-check"))
  await until(async()=>calls.length===1&&!(await exists(p+".lock")))
  assert.equal(errors.length,0)
  assert.equal((await fs.stat(p)).mode & 0o777,0o600)
}))

test("malformed UTF-8 is rejected byte-for-byte even inside otherwise parseable JSON",async()=>setup(async(dir,errors)=>{
  const p=path.join(dir,"state.json"), calls=[]
  const invalid=Buffer.concat([Buffer.from('{"lastRun":0,"note":"'),Buffer.from([0xff]),Buffer.from('"}')])
  await fs.writeFile(p,invalid)
  ;(await hook(p,calls)).event(event("invalid-utf8"))
  await until(async()=>errors.length===1 && !(await exists(p+".lock")))
  assert.match(errors[0],/Invalid UTF-8 or JSON/)
  assert.deepEqual(await fs.readFile(p),invalid)
  assert.equal(calls.length,0)
}))
test("nonregular synthetic metadata blocks before state open",async()=>setup(async(dir,errors)=>{
  const p=path.join(dir,"state.json"),calls=[]
  const original='{"lastRun":0}'
  await fs.writeFile(p,original)
  nonregularMetadataFor=p
  ;(await hook(p,calls)).event(event("metadata-not-regular"))
  await until(async()=>errors.length===1 && !(await exists(p+".lock")))
  assert.match(errors[0],/regular file/)
  assert.equal(nonregularOpenCalls,0)
  assert.equal(await fs.readFile(p,"utf8"),original)
  assert.equal(calls.length,0)
}))
test("synthetic symlink state rejected, target and link preserved", {skip:process.platform==="win32"},async()=>setup(async(dir,errors)=>{
  const p=path.join(dir,"state.json"), target=path.join(dir,"target.json"), calls=[]
  const data='{"lastRun":0}'
  await fs.writeFile(target,data)
  await fs.symlink(target,p)
  ;(await hook(p,calls)).event(event("symlink"))
  await until(async()=>errors.length===1 && !(await exists(p+".lock")))
  assert.match(errors[0],/regular file/)
  assert.equal(await fs.readFile(target,"utf8"),data)
  assert.equal((await fs.lstat(p)).isSymbolicLink(),true)
  assert.equal(calls.length,0)
}))

test("synthetic post-open metadata change closes handle without reading",async()=>setup(async(dir,errors)=>{
  const p=path.join(dir,"state.json"),calls=[]
  const original='{"lastRun":0}'
  await fs.writeFile(p,original)
  nonregularAfterOpenFor=p
  ;(await hook(p,calls)).event(event("changed-after-open"))
  await until(async()=>errors.length===1 && !(await exists(p+".lock")))
  assert.match(errors[0],/nonregular file/)
  assert.equal(afterOpenReads,0)
  assert.equal(afterOpenClosed,true)
  assert.equal(await fs.readFile(p,"utf8"),original)
  assert.equal(calls.length,0)
}))
