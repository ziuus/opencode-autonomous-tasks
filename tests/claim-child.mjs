import { readFile } from "node:fs/promises"
import plugin from "../src/index.ts"
const [stateFile,id]=process.argv.slice(2)
const h=await plugin({client:{session:{async promptAsync(){
  if(typeof JSON.parse(await readFile(stateFile,"utf8")).lastRun!=="number")throw Error("missing claim")
  process.send({submitted:id})
  await new Promise(r=>setTimeout(r,80))
}}}},{enabled:true,prompt:"SYNTHETIC NO ACTION",stateFile,cooldownMs:3600000})
process.on("message",msg=>{
  if(msg==="go"){
    h.event({event:{type:"session.created",properties:{info:{id}}}})
    setTimeout(()=>process.exit(0),250)
  }
})
process.send({ready:true})
