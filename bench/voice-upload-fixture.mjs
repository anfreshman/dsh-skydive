import { Readable } from 'node:stream'
import { registerHttp } from '../lib/http.js'

// Invoke the registered upload route with no network or audio devices.
export function postVoice(engine, transcribe, wav = toneWav()) {
  const http = registerHttp({
    webServer: { register: () => () => {} },
    speechToText: {
      snapshot: () => ({ providers: [{ id: 'fixture', phase: 'ready' }] }),
      listProviders: () => [{ id: 'fixture' }],
      resolve: spec => spec,
      transcribe,
    },
  }, { engine })
  const req = Object.assign(Readable.from([wav]), {
    method: 'POST', url: '/skydive/voice/utterance', headers: { 'content-type': 'audio/wav' },
  })
  let status, body
  return http.handle(req, {
    writeHead(code) { status = code },
    end(text) { body = JSON.parse(text) },
  }).then(() => ({ status, body })).finally(() => http.dispose())
}

function toneWav() {
  const wav = Buffer.alloc(44 + 16000)
  wav.write('RIFF', 0)
  wav.writeUInt32LE(wav.length - 8, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(16000, 24)
  wav.writeUInt32LE(32000, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(wav.length - 44, 40)
  for (let i = 0; i < 8000; i++) wav.writeInt16LE(Math.round(4000 * Math.sin(i * Math.PI / 40)), 44 + i * 2)
  return wav
}
