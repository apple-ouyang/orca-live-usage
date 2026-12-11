import { Worker } from 'node:worker_threads'
import { cpSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const dir=mkdtempSync(join(tmpdir(),'orca-live-worker-'))
cpSync(process.cwd(),dir,{recursive:true})
const start=performance.now()
const workers=[]
for(let i=0;i<8;i++){
  workers.push(new Promise((resolve,reject)=>{
    const worker=new Worker(join(dir,'.perf/bench-worker.mjs'),{workerData:{home:process.env.HOME_DIR,runs:10}})
    worker.on('message',resolve); worker.on('error',reject); worker.on('exit',code=>{if(code!==0)reject(new Error(`exit ${code}`))})
  }))
}
await Promise.all(workers)
console.log({wallMs:performance.now()-start,workers:8,runsPerWorker:10})
rmSync(dir,{recursive:true,force:true})
