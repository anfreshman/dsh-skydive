import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { NativeBridge } from '../lib/native-bridge.js'

const fixture = fileURLToPath(new URL('./native-cancel-reader.ps1', import.meta.url))
export class PipeFixture extends NativeBridge {
  _spawnNative() {
    return spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', fixture, '-Pipe'], {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    })
  }
}
