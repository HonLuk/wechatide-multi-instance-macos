import assert from 'node:assert/strict'
import http from 'node:http'
import test from 'node:test'
import { WebSocketServer } from 'ws'
import { setDeviceViaCdp } from '../scripts/cdp-device.mjs'

test('setDeviceViaCdp selects the project target and dispatches a custom device', async () => {
  const projectPath = '/tmp/cdp-device-project'
  const wsServer = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await new Promise((resolve) => wsServer.once('listening', resolve))
  const wsPort = wsServer.address().port

  let evaluatedExpression = ''
  wsServer.on('connection', (socket) => {
    socket.on('message', (raw) => {
      const message = JSON.parse(raw.toString())
      if (message.method === 'Runtime.enable') {
        socket.send(JSON.stringify({ id: message.id, result: {} }))
        return
      }
      if (message.method === 'Runtime.evaluate') {
        evaluatedExpression = message.params.expression
        socket.send(JSON.stringify({
          id: message.id,
          result: {
            result: {
              value: {
                ok: true,
                current: 30,
                title: 'Codex 390x844@3',
                width: 390,
                height: 844,
                dpr: 3,
              },
            },
          },
        }))
      }
    })
  })

  const targetUrl = new URL('file:///Applications/wechatwebdevtools.app/electron-project-lite.html')
  targetUrl.searchParams.set('projectpath', projectPath)
  const httpServer = http.createServer((request, response) => {
    if (request.url !== '/json/list') {
      response.writeHead(404)
      response.end()
      return
    }
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify([{
      id: 'project-target',
      type: 'page',
      url: targetUrl.toString(),
      webSocketDebuggerUrl: `ws://127.0.0.1:${wsPort}/devtools/page/project-target`,
    }]))
  })
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
  const cdpPort = httpServer.address().port

  try {
    const result = await setDeviceViaCdp({
      cdpPort,
      projectPath,
      device: {
        name: 'Codex 390x844@3',
        width: 390,
        height: 844,
        dpr: 3,
      },
    })
    assert.equal(result.ok, true)
    assert.equal(result.title, 'Codex 390x844@3')
    assert.match(evaluatedExpression, /window\.store/)
    assert.match(evaluatedExpression, /__reactFiber/)
    assert.match(evaluatedExpression, /react-redux-context/)
    assert.match(evaluatedExpression, /TOOLBAR_ADD_DEVICE/)
    assert.match(evaluatedExpression, /Codex 390x844@3/)
  } finally {
    await new Promise((resolve) => httpServer.close(resolve))
    await new Promise((resolve) => wsServer.close(resolve))
  }
})
