import path from 'node:path'
import WebSocket from 'ws'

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

async function readTargets(cdpPort) {
  const response = await fetch(`http://127.0.0.1:${cdpPort}/json/list`, {
    signal: AbortSignal.timeout(3000),
  })
  if (!response.ok) {
    throw new Error(`读取 CDP target 失败：HTTP ${response.status}`)
  }
  const targets = await response.json()
  if (!Array.isArray(targets)) {
    throw new Error('CDP target 列表格式无效')
  }
  return targets
}

function projectPathFromTarget(target) {
  try {
    const url = new URL(target.url)
    return url.searchParams.get('projectpath') || ''
  } catch {
    return ''
  }
}

function selectProjectTarget(targets, projectPath) {
  const expected = path.resolve(projectPath)
  return targets.find((target) => (
    target.type === 'page'
    && target.webSocketDebuggerUrl
    && Boolean(projectPathFromTarget(target))
    && path.resolve(projectPathFromTarget(target)) === expected
    && (
      target.url.includes('electron-project.html')
      || target.url.includes('electron-project-lite.html')
    )
  )) || null
}

function buildExpression(device) {
  const payload = JSON.stringify(device)
  return `(() => {
    const findStore = () => {
      if (window.store && typeof window.store.getState === 'function') {
        return { store: window.store, source: 'window.store' };
      }
      const control = document.querySelector('#simulator-toolbar-device');
      const fiberKey = control && Object.keys(control).find((key) => key.startsWith('__reactFiber'));
      let fiber = fiberKey ? control[fiberKey] : null;
      while (fiber) {
        let dependency = fiber.dependencies && fiber.dependencies.firstContext;
        while (dependency) {
          const value = dependency.memoizedValue;
          const candidate = value && value.store ? value.store : value;
          if (candidate && typeof candidate.getState === 'function' && typeof candidate.dispatch === 'function') {
            return { store: candidate, source: 'react-redux-context' };
          }
          dependency = dependency.next;
        }
        fiber = fiber.return;
      }
      return null;
    };
    const found = findStore();
    if (!found) return { ok: false, error: 'IDE Redux store unavailable' };
    const store = found.store;
    const desired = ${payload};
    const state = store.getState();
    const toolbar = state.toolbar;
    if (!toolbar || !toolbar.device || !Array.isArray(toolbar.device.list)) {
      return { ok: false, error: 'toolbar device state unavailable' };
    }
    const list = toolbar.device.list;
    if (typeof desired === 'string') {
      const index = list.findIndex((entry) => entry.name === desired);
      if (index < 0) return { ok: false, error: 'device not found', desired };
      store.dispatch({ type: 'TOOLBAR_SELECT_DEVICE', data: index });
    } else {
      const existing = list.findIndex((entry) => entry.name === desired.name);
      if (existing >= 0) {
        store.dispatch({ type: 'TOOLBAR_SELECT_DEVICE', data: existing });
      } else {
        store.dispatch({
          type: 'TOOLBAR_ADD_DEVICE',
          data: {
            name: desired.name,
            width: desired.width,
            height: desired.height,
            dpr: desired.dpr,
            hasNotch: false,
            safeAreaInsetBottom: 0,
            useTitleBar: false,
            useStatusBar: true
          }
        });
      }
    }
    const next = store.getState().toolbar;
    window.dispatchEvent(new Event('resize'));
    return {
      ok: true,
      source: found.source,
      current: next.device.current,
      title: next.deviceInfo && next.deviceInfo.title,
      width: next.deviceInfo && next.deviceInfo.screenWidth,
      height: next.deviceInfo && next.deviceInfo.screenHeight,
      dpr: next.deviceInfo && next.deviceInfo.dpr
    };
  })()`
}

export async function setDeviceViaCdp({
  cdpPort,
  projectPath,
  device,
  timeoutMs = 10000,
}) {
  if (!cdpPort) throw new Error('实例没有可用的 CDP 端口')
  const targets = await readTargets(cdpPort)
  const target = selectProjectTarget(targets, projectPath)
  if (!target) {
    throw new Error(`找不到项目的 Electron 页面 target：${projectPath}`)
  }

  const socket = new WebSocket(target.webSocketDebuggerUrl)
  await withTimeout(new Promise((resolve, reject) => {
    socket.once('open', resolve)
    socket.once('error', reject)
  }), timeoutMs, 'CDP 连接')

  let messageId = 0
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
    const id = ++messageId
    return withTimeout(new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject })
      socket.send(JSON.stringify({ id, method, params }))
    }), timeoutMs, method)
  }

  try {
    await send('Runtime.enable')
    const result = await send('Runtime.evaluate', {
      expression: buildExpression(device),
      returnByValue: true,
      awaitPromise: true,
    })
    if (result?.exceptionDetails) {
      throw new Error(result.exceptionDetails.text || '设备切换脚本执行失败')
    }
    const value = result?.result?.value
    if (!value?.ok) {
      throw new Error(value?.error || '设备切换失败')
    }
    return {
      targetId: target.id,
      ...value,
    }
  } finally {
    socket.close()
  }
}
