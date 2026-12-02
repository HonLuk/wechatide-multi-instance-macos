import WebSocket from 'ws'

const QR_IMAGE_EXPRESSION = `([...document.images].find((image) => (
  String(image.src).includes('/connect/qrcode/')
)) || {}).src || null`

const LOGIN_PAGE_SNAPSHOT_EXPRESSION = `(() => {
  const isVisible = (element) => {
    if (!element) return false;
    const style = getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    return (
      style.display !== 'none'
      && style.visibility !== 'hidden'
      && rect.width > 0
      && rect.height > 0
    );
  };
  const quickLogin = [...document.querySelectorAll('.js_quick_login_btn')]
    .find(isVisible);
  const retry = [...document.querySelectorAll('a,button,[role=button]')]
    .find((element) => isVisible(element)
      && /重试|再次登录|刷新/.test(element.innerText || ''));
  const qrImage = [...document.images]
    .find((image) => String(image.src).includes('/connect/qrcode/'));
  return {
    quickLoginVisible: Boolean(quickLogin),
    retryVisible: Boolean(retry),
    qrUrl: qrImage ? String(qrImage.src) : null,
    text: (document.body?.innerText || '').slice(0, 2000),
  };
})()`

const SWITCH_TO_QR_LOGIN_EXPRESSION = `(() => {
  const isVisible = (element) => {
    const style = getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    return (
      style.display !== 'none'
      && style.visibility !== 'hidden'
      && rect.width > 0
      && rect.height > 0
    );
  };
  const control = [...document.querySelectorAll('.js_switchToNormal')]
    .find(isVisible);
  if (!control) return false;
  control.click();
  return true;
})()`

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

function withTimeout(promise, timeoutMs, label) {
  let timer
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`${label} 超时（${timeoutMs}ms）`)),
        timeoutMs,
      )
    }),
  ]).finally(() => clearTimeout(timer))
}

export function selectLoginTarget(targets) {
  return targets.find((target) => (
    target.webSocketDebuggerUrl
    && (
      String(target.title || '').includes('微信登录')
      || String(target.url || '').includes('open.weixin.qq.com/connect/qrconnect')
    )
  )) || null
}

export function classifyLoginPage(snapshot) {
  if (snapshot?.quickLoginVisible) return 'awaiting_confirmation'
  const text = String(snapshot?.text || '')
  if (
    snapshot?.retryVisible
    && /(二维码.*(?:失效|过期)|重新获取二维码|登录已过期)/.test(text)
  ) {
    return 'expired'
  }
  if (/扫描成功|扫码成功|已扫码|请在手机上确认|正在登录/.test(text)) {
    return 'scan_pending'
  }
  if (snapshot?.qrUrl) return 'qr_ready'
  return 'unknown'
}

function imageFormat(bytes, contentType) {
  if (
    bytes.length >= 3
    && bytes[0] === 0xff
    && bytes[1] === 0xd8
    && bytes[2] === 0xff
  ) {
    return { extension: 'jpg', mimeType: 'image/jpeg' }
  }
  if (
    bytes.length >= 8
    && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return { extension: 'png', mimeType: 'image/png' }
  }
  if (
    bytes.length >= 12
    && bytes.toString('ascii', 0, 4) === 'RIFF'
    && bytes.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return { extension: 'webp', mimeType: 'image/webp' }
  }
  throw new Error(`下载内容不是受支持的二维码图片：${contentType || 'unknown content type'}`)
}

async function waitForNewQrUrl(evaluate, previousUrl, attempts) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    await sleep(250)
    const candidate = await evaluate(QR_IMAGE_EXPRESSION).catch(() => null)
    if (candidate && candidate !== previousUrl) return candidate
  }
  return null
}

async function openLoginPage(cdpPort, timeoutMs) {
  const response = await fetch(`http://127.0.0.1:${cdpPort}/json/list`, {
    signal: AbortSignal.timeout(3000),
  })
  if (!response.ok) {
    throw new Error(`读取实例 CDP target 失败：HTTP ${response.status}`)
  }
  const targets = await response.json()
  if (!Array.isArray(targets)) {
    throw new Error('实例 CDP target 列表格式无效')
  }
  const target = selectLoginTarget(targets)
  if (!target) return null

  const socket = new WebSocket(target.webSocketDebuggerUrl)
  await withTimeout(new Promise((resolve, reject) => {
    socket.once('open', resolve)
    socket.once('error', reject)
  }), timeoutMs, 'CDP 连接')

  let nextId = 0
  const pending = new Map()
  socket.on('message', (raw) => {
    let message
    try {
      message = JSON.parse(raw.toString())
    } catch {
      return
    }
    if (!message.id || !pending.has(message.id)) return
    const { resolve, reject } = pending.get(message.id)
    pending.delete(message.id)
    if (message.error) reject(new Error(message.error.message || 'CDP 命令失败'))
    else resolve(message.result)
  })
  const send = (method, params = {}) => {
    const id = ++nextId
    return withTimeout(new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject })
      socket.send(JSON.stringify({ id, method, params }))
    }), timeoutMs, method)
  }
  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    })
    if (result?.exceptionDetails) {
      throw new Error(result.exceptionDetails.text || '微信登录页脚本执行失败')
    }
    return result?.result?.value
  }
  return {
    target,
    send,
    evaluate,
    close: () => socket.close(),
  }
}

async function readLoginQrUrl(cdpPort, timeoutMs, refresh) {
  const page = await openLoginPage(cdpPort, timeoutMs)
  if (!page) {
    throw new Error('当前实例没有微信登录页；请确认实例正在等待登录')
  }

  try {
    const snapshot = await page.evaluate(LOGIN_PAGE_SNAPSHOT_EXPRESSION)
    const loginState = classifyLoginPage(snapshot)
    if (loginState === 'awaiting_confirmation') {
      throw new Error('微信二维码已经扫描成功，正在等待桌面确认；直接执行 start，不要刷新二维码')
    }
    if (loginState === 'scan_pending') {
      throw new Error('微信二维码已经扫描，手机端尚未确认；请直接执行 start，不要刷新二维码')
    }

    let qrUrl = snapshot?.qrUrl || null
    let refreshed = false
    let refreshMethod = null

    if (refresh) {
      const refreshControl = await page.evaluate(`(() => {
        const control = [...document.querySelectorAll('a,button,[role=button]')]
          .find((item) => /重试|再次登录|刷新/.test(item.innerText || ''));
        if (!control) return null;
        const text = control.innerText;
        control.click();
        return text;
      })()`).catch(() => null)
      const afterClick = await waitForNewQrUrl(page.evaluate, qrUrl, 20)
      if (afterClick) {
        qrUrl = afterClick
        refreshed = true
        refreshMethod = refreshControl ? 'control' : 'auto'
      } else {
        await page.send('Page.reload', { ignoreCache: false })
        const afterReload = await waitForNewQrUrl(page.evaluate, qrUrl, 20)
        if (!afterReload) {
          throw new Error('微信登录二维码刷新后未更新，请稍后重试')
        }
        qrUrl = afterReload
        refreshed = true
        refreshMethod = 'reload'
      }
    }

    if (!qrUrl) {
      throw new Error('微信登录页已打开，但没有找到二维码图片')
    }
    const parsed = new URL(qrUrl)
    if (
      parsed.protocol !== 'https:'
      || parsed.hostname !== 'open.weixin.qq.com'
      || !parsed.pathname.startsWith('/connect/qrcode/')
    ) {
      throw new Error('微信登录页返回了非预期的二维码地址')
    }
    return {
      targetId: page.target.id,
      qrUrl,
      refreshed,
      refreshMethod,
    }
  } finally {
    page.close()
  }
}

export async function inspectLoginPage({
  cdpPort,
  timeoutMs = 10000,
}) {
  if (!cdpPort) throw new Error('实例没有可用的 CDP 端口')
  const page = await openLoginPage(cdpPort, timeoutMs)
  if (!page) return { present: false, state: 'not_login' }
  try {
    const snapshot = await page.evaluate(LOGIN_PAGE_SNAPSHOT_EXPRESSION)
    return {
      present: true,
      targetId: page.target.id,
      state: classifyLoginPage(snapshot),
    }
  } finally {
    page.close()
  }
}

export async function switchToQrLogin({
  cdpPort,
  timeoutMs = 10000,
}) {
  if (!cdpPort) throw new Error('实例没有可用的 CDP 端口')
  const page = await openLoginPage(cdpPort, timeoutMs)
  if (!page) {
    return {
      present: false,
      switched: false,
    }
  }
  try {
    const switched = await page.evaluate(SWITCH_TO_QR_LOGIN_EXPRESSION)
    return {
      present: true,
      targetId: page.target.id,
      switched: Boolean(switched),
    }
  } finally {
    page.close()
  }
}

export async function extractLoginQr({
  cdpPort,
  timeoutMs = 10000,
  fetchImpl = fetch,
  refresh = false,
}) {
  if (!cdpPort) throw new Error('实例没有可用的 CDP 端口')
  const {
    targetId,
    qrUrl,
    refreshed,
    refreshMethod,
  } = await readLoginQrUrl(cdpPort, timeoutMs, refresh)
  const response = await withTimeout(
    fetchImpl(qrUrl, { signal: AbortSignal.timeout(timeoutMs) }),
    timeoutMs,
    '下载微信登录二维码',
  )
  if (!response.ok) {
    throw new Error(`下载微信登录二维码失败：HTTP ${response.status}`)
  }
  const bytes = Buffer.from(await response.arrayBuffer())
  if (bytes.length < 1000) {
    throw new Error(`微信登录二维码图片异常：仅 ${bytes.length} 字节`)
  }
  const contentType = response.headers.get('content-type')
  return {
    targetId,
    bytes,
    contentType,
    refreshed,
    refreshMethod,
    ...imageFormat(bytes, contentType),
  }
}
