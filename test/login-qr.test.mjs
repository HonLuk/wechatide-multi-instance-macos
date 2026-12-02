import assert from 'node:assert/strict'
import http from 'node:http'
import test from 'node:test'
import { WebSocketServer } from 'ws'
import {
  classifyLoginPage,
  extractLoginQr,
  inspectLoginPage,
  selectLoginTarget,
  switchToQrLogin,
} from '../scripts/login-qr.mjs'

const QR_URL = 'https://open.weixin.qq.com/connect/qrcode/test-code'

function isSnapshotExpression(expression) {
  return expression.includes('quickLoginVisible')
}

test('selectLoginTarget finds the WeChat login webview', () => {
  const target = {
    id: 'login-target',
    title: '微信登录',
    type: 'webview',
    url: 'https://open.weixin.qq.com/connect/qrconnect?appid=test',
    webSocketDebuggerUrl: 'ws://127.0.0.1/1',
  }
  assert.equal(selectLoginTarget([target]), target)
  assert.equal(selectLoginTarget([{ id: 'other', title: 'project' }]), null)
})

test('classifyLoginPage distinguishes QR, scanned, confirmation, and expiry states', () => {
  assert.equal(classifyLoginPage({
    qrUrl: QR_URL,
    text: '请使用微信扫描二维码登录',
  }), 'qr_ready')
  assert.equal(classifyLoginPage({
    qrUrl: QR_URL,
    text: '扫描成功，请在手机上确认登录',
  }), 'scan_pending')
  assert.equal(classifyLoginPage({
    quickLoginVisible: true,
    qrUrl: QR_URL,
    text: '微信快捷登录',
  }), 'awaiting_confirmation')
  assert.equal(classifyLoginPage({
    retryVisible: true,
    qrUrl: QR_URL,
    text: '二维码已失效，请重试',
  }), 'expired')
})

test('extractLoginQr reads the instance QR image without exposing its URL', async () => {
  const wsServer = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await new Promise((resolve) => wsServer.once('listening', resolve))
  const wsPort = wsServer.address().port
  wsServer.on('connection', (socket) => {
    socket.on('message', (raw) => {
      const message = JSON.parse(raw.toString())
      if (message.method !== 'Runtime.evaluate') return
      const value = isSnapshotExpression(message.params.expression)
        ? {
            quickLoginVisible: false,
            retryVisible: false,
            qrUrl: QR_URL,
            text: '请使用微信扫描二维码登录',
          }
        : QR_URL
      socket.send(JSON.stringify({
        id: message.id,
        result: {
          result: {
            value,
          },
        },
      }))
    })
  })

  const httpServer = http.createServer((request, response) => {
    if (request.url !== '/json/list') {
      response.writeHead(404)
      response.end()
      return
    }
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify([{
      id: 'login-target',
      title: '微信登录',
      type: 'webview',
      url: 'https://open.weixin.qq.com/connect/qrconnect?appid=test',
      webSocketDebuggerUrl: `ws://127.0.0.1:${wsPort}/devtools/page/login-target`,
    }]))
  })
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
  const cdpPort = httpServer.address().port
  const jpeg = Buffer.alloc(2048, 0x20)
  jpeg.set([0xff, 0xd8, 0xff], 0)

  try {
    const result = await extractLoginQr({
      cdpPort,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'image/jpeg' }),
        arrayBuffer: async () => jpeg.buffer.slice(
          jpeg.byteOffset,
          jpeg.byteOffset + jpeg.byteLength,
        ),
      }),
    })
    assert.equal(result.extension, 'jpg')
    assert.equal(result.mimeType, 'image/jpeg')
    assert.equal(result.bytes.length, jpeg.length)
    assert.equal(result.refreshed, false)
    assert.equal(result.refreshMethod, null)
    assert.equal(Object.hasOwn(result, 'qrUrl'), false)
  } finally {
    await new Promise((resolve) => httpServer.close(resolve))
    await new Promise((resolve) => wsServer.close(resolve))
  }
})

test('extractLoginQr refreshes an expired QR before exporting it', async () => {
  const wsServer = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await new Promise((resolve) => wsServer.once('listening', resolve))
  const wsPort = wsServer.address().port
  let qrReadCount = 0
  wsServer.on('connection', (socket) => {
    socket.on('message', (raw) => {
      const message = JSON.parse(raw.toString())
      if (message.method !== 'Runtime.evaluate') return
      const isRefreshClick = message.params.expression.includes('control.click()')
      if (isRefreshClick) {
        socket.send(JSON.stringify({
          id: message.id,
          result: { result: { value: '重试' } },
        }))
        return
      }
      if (isSnapshotExpression(message.params.expression)) {
        socket.send(JSON.stringify({
          id: message.id,
          result: {
            result: {
              value: {
                quickLoginVisible: false,
                retryVisible: true,
                qrUrl: 'https://open.weixin.qq.com/connect/qrcode/expired-code',
                text: '二维码已失效，请重试',
              },
            },
          },
        }))
        return
      }
      qrReadCount += 1
      socket.send(JSON.stringify({
        id: message.id,
        result: {
          result: {
            value: qrReadCount === 1
              ? 'https://open.weixin.qq.com/connect/qrcode/expired-code'
              : 'https://open.weixin.qq.com/connect/qrcode/fresh-code',
          },
        },
      }))
    })
  })

  const httpServer = http.createServer((request, response) => {
    if (request.url !== '/json/list') {
      response.writeHead(404)
      response.end()
      return
    }
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify([{
      id: 'login-target',
      title: '微信登录',
      type: 'webview',
      url: 'https://open.weixin.qq.com/connect/qrconnect?appid=test',
      webSocketDebuggerUrl: `ws://127.0.0.1:${wsPort}/devtools/page/login-target`,
    }]))
  })
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
  const cdpPort = httpServer.address().port
  const jpeg = Buffer.alloc(2048, 0x20)
  jpeg.set([0xff, 0xd8, 0xff], 0)

  try {
    const result = await extractLoginQr({
      cdpPort,
      refresh: true,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'image/jpeg' }),
        arrayBuffer: async () => jpeg.buffer.slice(
          jpeg.byteOffset,
          jpeg.byteOffset + jpeg.byteLength,
        ),
      }),
    })
    assert.equal(result.refreshed, true)
    assert.equal(result.refreshMethod, 'control')
    assert.ok(qrReadCount >= 2)
  } finally {
    await new Promise((resolve) => httpServer.close(resolve))
    await new Promise((resolve) => wsServer.close(resolve))
  }
})

test('inspectLoginPage reports scanned confirmation without refreshing the QR', async () => {
  const wsServer = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await new Promise((resolve) => wsServer.once('listening', resolve))
  const wsPort = wsServer.address().port
  wsServer.on('connection', (socket) => {
    socket.on('message', (raw) => {
      const message = JSON.parse(raw.toString())
      if (message.method !== 'Runtime.evaluate') return
      socket.send(JSON.stringify({
        id: message.id,
        result: {
          result: {
            value: {
              quickLoginVisible: true,
              retryVisible: false,
              qrUrl: QR_URL,
              text: '微信快捷登录',
            },
          },
        },
      }))
    })
  })

  const httpServer = http.createServer((request, response) => {
    if (request.url !== '/json/list') {
      response.writeHead(404)
      response.end()
      return
    }
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify([{
      id: 'login-target',
      title: '微信登录',
      type: 'webview',
      url: 'https://open.weixin.qq.com/connect/qrconnect?appid=test',
      webSocketDebuggerUrl: `ws://127.0.0.1:${wsPort}/devtools/page/login-target`,
    }]))
  })
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
  const cdpPort = httpServer.address().port

  try {
    const result = await inspectLoginPage({ cdpPort })
    assert.deepEqual(result, {
      present: true,
      targetId: 'login-target',
      state: 'awaiting_confirmation',
    })
    await assert.rejects(
      extractLoginQr({
        cdpPort,
        refresh: true,
        fetchImpl: async () => {
          throw new Error('不应下载二维码')
        },
      }),
      /不要刷新二维码/,
    )
  } finally {
    await new Promise((resolve) => httpServer.close(resolve))
    await new Promise((resolve) => wsServer.close(resolve))
  }
})

test('switchToQrLogin leaves a cached account confirmation without selecting it', async () => {
  const wsServer = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await new Promise((resolve) => wsServer.once('listening', resolve))
  const wsPort = wsServer.address().port
  wsServer.on('connection', (socket) => {
    socket.on('message', (raw) => {
      const message = JSON.parse(raw.toString())
      if (message.method !== 'Runtime.evaluate') return
      assert.match(message.params.expression, /js_switchToNormal/)
      socket.send(JSON.stringify({
        id: message.id,
        result: { result: { value: true } },
      }))
    })
  })

  const httpServer = http.createServer((request, response) => {
    if (request.url !== '/json/list') {
      response.writeHead(404)
      response.end()
      return
    }
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify([{
      id: 'login-target',
      title: '微信登录',
      type: 'webview',
      url: 'https://open.weixin.qq.com/connect/qrconnect?appid=test',
      webSocketDebuggerUrl: `ws://127.0.0.1:${wsPort}/devtools/page/login-target`,
    }]))
  })
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
  const cdpPort = httpServer.address().port

  try {
    const result = await switchToQrLogin({ cdpPort })
    assert.deepEqual(result, {
      present: true,
      targetId: 'login-target',
      switched: true,
    })
  } finally {
    await new Promise((resolve) => httpServer.close(resolve))
    await new Promise((resolve) => wsServer.close(resolve))
  }
})
