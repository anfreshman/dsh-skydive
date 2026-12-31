import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

function helper(program, args) {
  const child = spawn(program, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] })
  let pending, line = '', failure
  function fail(error) {
    failure = error
    pending?.reject(error)
  }
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', chunk => {
    line += chunk
    if (line.endsWith('\n')) {
      pending?.resolve(line)
      line = ''
    }
  })
  child.on('error', fail)
  child.stdin.on('error', fail)
  child.on('close', code => fail(new Error(program + ' speech helper exited ' + code)))
  return {
    close() { child.stdin.end() },
    async request(data) {
      if (failure) throw failure
      assert.ok(!pending)
      pending = Promise.withResolvers()
      const timer = setTimeout(() => {
        fail(new Error(program + ' speech helper timed out'))
        child.kill()
      }, 15000)
      try {
        child.stdin.write(JSON.stringify(data) + '\n')
        return JSON.parse(await pending.promise)
      } finally {
        clearTimeout(timer)
        pending = null
      }
    },
  }
}

export function createSpeechWorkers(modelDirectory) {
  const windows = helper('pwsh', ['-NoProfile', '-NonInteractive', '-File', fileURLToPath(new URL('./voice-offline.ps1', import.meta.url))])
  const offline = modelDirectory ? helper('python', ['-I', fileURLToPath(new URL('./voice-sensevoice.py', import.meta.url)),
    modelDirectory]) : null
  return { windows, offline }
}
