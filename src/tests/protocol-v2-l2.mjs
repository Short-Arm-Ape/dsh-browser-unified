#!/usr/bin/env node
/**
 * protocol-v2-l2.mjs — v0.12 L2 回归：hello v2 / degraded / normalizeHello / sandbox 生命周期骨架。
 * 不碰真浏览器（真机验收另见 tools/accept/accept-l2-chrome.mjs）。
 */
import { createServer } from 'node:net'
import { mkdtempSync, rmSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '..')
const coreDist = path.join(repo, 'packages', 'browser-unified-core', 'dist', 'index.js')
const pluginLib = path.join(repo, 'packages', 'browser-unified-plugin', 'lib')

const { BridgeServer, normalizeHello, BRIDGE_PROTOCOL_VERSION, SINGLE_BRIDGE_PROTOCOL_NOTE } = await import(pathToFileURL(coreDist).href)
const { BrowserSandbox } = await import(pathToFileURL(path.join(pluginLib, 'sandbox.js')).href)

let passed = 0
let failed = 0
function check(name, cond, detail = '') {
  if (cond) { passed += 1; console.log('  ok  ' + name) }
  else { failed += 1; console.log('  FAIL ' + name + (detail ? ' — ' + detail : '')) }
}

async function freePort() {
  return await new Promise((resolve, reject) => {
    const s = createServer()
    s.listen(0, '127.0.0.1', () => {
      const a = s.address()
      const p = typeof a === 'object' && a ? a.port : 0
      s.close(() => resolve(p))
    })
    s.on('error', reject)
  })
}

function connectWs(port, token) {
  // Minimal RFC6455 client using undici/websocket if available, else manual
  return new Promise(async (resolve, reject) => {
    try {
      const { WebSocket: WS } = await import('ws').catch(() => ({ WebSocket: null }))
      if (WS) {
        const ws = new WS('ws://127.0.0.1:' + port + '/ws?token=' + encodeURIComponent(token))
        ws.on('open', () => resolve(ws))
        ws.on('error', reject)
        return
      }
    } catch {}
    // Node 22+ global WebSocket
    if (typeof WebSocket !== 'undefined') {
      const ws = new WebSocket('ws://127.0.0.1:' + port + '/ws?token=' + encodeURIComponent(token))
      ws.addEventListener('open', () => resolve(ws))
      ws.addEventListener('error', (e) => reject(e))
      return
    }
    reject(new Error('no WebSocket client'))
  })
}

console.log('protocol-v2-l2')
check('BRIDGE_PROTOCOL_VERSION is 2', BRIDGE_PROTOCOL_VERSION === 2, String(BRIDGE_PROTOCOL_VERSION))
check('SINGLE_BRIDGE note mentions 单桥', typeof SINGLE_BRIDGE_PROTOCOL_NOTE === 'string' && SINGLE_BRIDGE_PROTOCOL_NOTE.includes('单桥'))

// normalizeHello
{
  const h1 = normalizeHello({ client: 'x', version: '1.0.56', protocol: 1, browser: { name: 'edge', version: '1', ua: '' }, extensionId: 'abc' }, { port: 9777 })
  check('v1 hello synthesizes instanceId', typeof h1.instanceId === 'string' && h1.instanceId.startsWith('legacy:'))
  check('v1 hello marks synthetic', h1.instanceIdSynthetic === true)
  const h2 = normalizeHello({ client: 'x', version: '1.1.0', protocol: 2, instanceId: 'uuid-1', browser: { name: 'chrome', version: '1', ua: '' }, windows: [{ id: 3, focused: true }] })
  check('v2 hello keeps instanceId', h2.instanceId === 'uuid-1')
  check('v2 hello not synthetic', h2.instanceIdSynthetic !== true)
  check('v2 hello windows', Array.isArray(h2.windows) && h2.windows[0]?.id === 3)
}

// A7: v2 bridge + v1 hello => degraded + protocolNote
{
  const port = await freePort()
  const shots = mkdtempSync(path.join(tmpdir(), 'l2-shots-'))
  const server = new BridgeServer({ port, token: 'dsh-local', shotsDir: shots })
  await server.start()
  const ws = await connectWs(port, 'dsh-local')
  await new Promise((r) => setTimeout(r, 50))
  ws.send(JSON.stringify({ type: 'hello', client: 'dsh-browser-extension', version: '1.0.56', protocol: 1, browser: { name: 'chrome', version: '120', ua: 'x' }, extensionId: 'ext1' }))
  await new Promise((r) => setTimeout(r, 100))
  const st = server.status
  check('A7 degraded=single-bridge', st.degraded === 'single-bridge', JSON.stringify(st.degraded))
  check('A7 protocolNote present', typeof st.protocolNote === 'string' && st.protocolNote.includes('单桥'))
  check('A7 still connected (not refused)', st.extensionConnected === true)
  check('A7 bridgeProtocol=2', st.bridgeProtocol === 2)
  check('A7 extensionProtocol=1', st.extensionProtocol === 1)
  check('A7 synthetic instanceId on status', st.hello?.instanceIdSynthetic === true)
  try { ws.close() } catch {}
  await server.stop()
  rmSync(shots, { recursive: true, force: true })
}

// v2 hello => no degraded
{
  const port = await freePort()
  const shots = mkdtempSync(path.join(tmpdir(), 'l2-shots2-'))
  const server = new BridgeServer({ port, token: 'dsh-local', shotsDir: shots })
  await server.start()
  const ws = await connectWs(port, 'dsh-local')
  ws.send(JSON.stringify({ type: 'hello', client: 'dsh-browser-extension', version: '1.1.0', protocol: 2, instanceId: 'inst-9', browser: { name: 'chrome', version: '157', ua: 'x' }, extensionId: 'ext2', windows: [{ id: 1, focused: true }] }))
  await new Promise((r) => setTimeout(r, 100))
  const st = server.status
  check('v2 hello degraded null', st.degraded === null, JSON.stringify(st.degraded))
  check('v2 hello protocolNote null', st.protocolNote === null)
  check('v2 hello instanceId', st.hello?.instanceId === 'inst-9')
  try { ws.close() } catch {}
  await server.stop()
  rmSync(shots, { recursive: true, force: true })
}

// sandbox status closed by default
{
  const sb = new BrowserSandbox()
  const st = sb.status()
  check('sandbox default env', st.env === 'sandbox')
  check('sandbox default closed', st.open === false)
}

console.log(passed + '/' + (passed + failed) + ' assertions')
if (failed > 0) process.exit(1)
