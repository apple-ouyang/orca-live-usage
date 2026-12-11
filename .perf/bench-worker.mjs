import { parentPort, workerData } from 'node:worker_threads'
import { createFileScanCache, scanRecentTurns } from '../scanner.mjs'
const cache=createFileScanCache()
for(let i=0;i<workerData.runs;i++) scanRecentTurns({home:workerData.home,maxRecentTurns:50,maxFilesPerProvider:8,cache})
parentPort.postMessage('done')
