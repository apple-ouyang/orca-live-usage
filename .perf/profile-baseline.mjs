#!/usr/bin/env node
import { writeFileSync } from 'node:fs'
import { scanRecentTurns, createFileScanCache } from '../scanner.mjs'

function coldBatch(n) {
  for (let i = 0; i < n; i++) scanRecentTurns({ home: process.env.HOME_DIR, maxRecentTurns: 50, maxFilesPerProvider: 8, cache: createFileScanCache() })
}
warmup()
function warmup() { coldBatch(3) }
coldBatch(30)
