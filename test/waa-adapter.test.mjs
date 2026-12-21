import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { spawn, spawnSync } from 'node:child_process'
import { resolve } from 'node:path'

const ADAPTER_DIR = resolve(process.cwd(), 'bench')

function findPython() {
  for (const cmd of ['python3', 'python']) {
    const r = spawnSync(cmd, ['--version'], { encoding: 'utf8', windowsHide: true })
    if (r.status === 0 && /Python 3\./i.test((r.stdout || '') + (r.stderr || ''))) return cmd
  }
  return null
}

test('WAA/OSWorld Python adapter translates minimalist DSL to pyautogui and calls /eval-frame', async (t) => {
  const py = findPython()
  if (!py) {
    t.skip('python3 not available in PATH')
    return
  }

  let receivedPayload = null
  const srv = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      receivedPayload = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, rawText: 'c 500 250\nte hello world\nk ctrl+s\ndone saved' }))
    })
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const { port } = srv.address()

  try {
    const script = `
import json, sys
sys.path.insert(0, sys.argv[1])
from waa_skydive_agent import SkydiveWaaAgent, dsl_line_to_pyautogui
assert dsl_line_to_pyautogui("c 500 500", 1920, 1080) == "pyautogui.click(960, 540)"
assert dsl_line_to_pyautogui("dc 100 200", 1000, 1000) == "pyautogui.doubleClick(100, 200)"
assert dsl_line_to_pyautogui("rc 250 750", 1000, 1000) == "pyautogui.rightClick(250, 750)"
assert dsl_line_to_pyautogui("k ctrl+shift+s") == 'pyautogui.hotkey("ctrl", "shift", "s")'
assert dsl_line_to_pyautogui("k esc") == 'pyautogui.press("escape")'
assert dsl_line_to_pyautogui("done ok") == "DONE"
assert dsl_line_to_pyautogui("fail nope") == "FAIL"
agent = SkydiveWaaAgent(dsh_base_url=f"http://127.0.0.1:{sys.argv[2]}/skydive", screen_w=1920, screen_h=1080, max_actions_per_step=4)
raw, acts = agent.predict("Save the draft", {"screenshot": b"fakepngbytes", "accessibility_tree": "[#1] button Save"})
print(json.dumps({"raw": raw, "acts": acts, "histLen": len(agent.history)}))
`
    const run = await new Promise((resolveRun) => {
      const child = spawn(py, ['-c', script, ADAPTER_DIR, String(port)], { windowsHide: true })
      let stdout = '', stderr = ''
      child.stdout.on('data', (d) => { stdout += d.toString('utf8') })
      child.stderr.on('data', (d) => { stderr += d.toString('utf8') })
      child.on('close', (status) => resolveRun({ status, stdout, stderr }))
    })
    assert.equal(run.status, 0, `python failed: ${run.stderr}`)
    const out = JSON.parse(run.stdout.trim())
    assert.deepEqual(out.acts, [
      'pyautogui.click(960, 270)',
      'pyautogui.write("hello world", interval=0.01); pyautogui.press(\'enter\')',
      'pyautogui.hotkey("ctrl", "s")',
      'DONE',
    ])
    assert.equal(out.histLen, 1)
    assert.equal(receivedPayload.reasoningEffort, 'off')
    assert.equal(receivedPayload.instruction, 'Save the draft')
  } finally {
    srv.close()
  }
})
