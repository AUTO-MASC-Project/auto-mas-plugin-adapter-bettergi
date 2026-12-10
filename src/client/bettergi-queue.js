async function readQueue(input, signal) {
  const response = await fetch('/api/ui/v1/query', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'bettergi.queue.read', input }),
    signal,
  })
  const result = await response.json()
  if (!response.ok || result.error) {
    if (response.status === 401 && !signal.aborted) window.dispatchEvent(new Event('cordis-auth-required'))
    throw new Error(result.error || '无法读取 BetterGI 任务队列')
  }
  return result.data
}

function button(label, onclick) {
  const element = document.createElement('button')
  element.type = 'button'
  element.className = 'el-button'
  element.textContent = label
  element.onclick = onclick
  return element
}

export function mount(element, initialContext) {
  const list = document.createElement('ol')
  list.style.cssText = 'padding-inline-start: 26px; margin: 6px 0;'
  const refresh = button('刷新任务队列', () => void load())
  const settingPanel = document.createElement('details')
  const settingTitle = document.createElement('summary')
  settingTitle.textContent = '一条龙任务设置'
  const settingFields = document.createElement('div')
  settingFields.style.cssText = 'display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 8px;'
  settingPanel.append(settingTitle, settingFields)
  const status = document.createElement('div')
  status.setAttribute('role', 'status')
  element.append(list, settingPanel, refresh, status)

  let context = initialContext
  let snapshot
  let request
  let settings = []

  function updateDraft() {
    if (settings.some(({ input }) => !input.validity.valid)) {
      context.onChange('')
      return
    }
    const patch = Object.fromEntries(settings.flatMap(({ field, input }) => {
      const value = field.kind === 'boolean' ? input.checked : field.kind === 'number' ? input.valueAsNumber : input.value
      return field.value === value ? [] : [[field.key, value]]
    }))
    const tasks = snapshot.tasks.map(({ id, enabled }) => ({ id, enabled }))
    context.onChange(JSON.stringify({ revision: snapshot.revision, tasks, ...(Object.keys(patch).length ? { patch } : {}) }))
  }

  function renderSettings() {
    settings = (snapshot?.settings ?? []).map(field => {
      const label = document.createElement('label')
      label.textContent = field.label
      const input = document.createElement(field.options ? 'select' : 'input')
      if (field.options) input.replaceChildren(...field.options.map(value => new Option(value, value)))
      else input.type = field.kind === 'boolean' ? 'checkbox' : field.kind
      if (field.kind === 'boolean') input.checked = field.value
      else {
        input.value = String(field.value)
        input.style.cssText = 'width: 100%; color: var(--el-text-color-primary); background: var(--el-bg-color); border: 1px solid var(--el-border-color); border-radius: var(--el-border-radius-base);'
      }
      if (field.kind === 'number') {
        input.required = true
        input.min = String(field.min)
        input.max = String(field.max ?? 2147483647)
      }
      if (field.kind === 'text' && !field.options) input.maxLength = 160
      input.oninput = updateDraft
      label.append(input)
      return { field, label, input }
    })
    settingFields.replaceChildren(...settings.map(({ label }) => label))
    settingPanel.hidden = settings.length === 0
  }

  function render() {
    list.replaceChildren()
    for (const [index, task] of (snapshot?.tasks ?? []).entries()) {
      const row = document.createElement('li')
      row.style.marginBottom = '6px'
      const label = document.createElement('label')
      label.style.marginInlineEnd = '12px'
      const enabled = document.createElement('input')
      enabled.type = 'checkbox'
      enabled.checked = task.enabled
      enabled.onchange = () => { task.enabled = enabled.checked; updateDraft() }
      label.append(enabled, document.createTextNode(` ${task.name}`))
      function move(offset) {
        const destination = index + offset
        const tasks = snapshot.tasks
        tasks[index] = tasks[destination]
        tasks[destination] = task
        updateDraft()
        render()
        list.children[destination].querySelector(offset < 0 ? 'button:first-of-type' : 'button:last-of-type')?.focus()
      }
      const up = button('上移', () => move(-1))
      const down = button('下移', () => move(1))
      up.disabled = index === 0
      down.disabled = index === snapshot.tasks.length - 1
      up.setAttribute('aria-label', `上移 ${task.name}`)
      down.setAttribute('aria-label', `下移 ${task.name}`)
      row.append(label, up, down)
      list.append(row)
    }
  }

  async function load() {
    request?.abort()
    context.onChange('')
    snapshot = undefined
    render()
    renderSettings()
    refresh.disabled = !context.scriptId || !context.inputs?.profile
    if (refresh.disabled) {
      status.textContent = '请选择一条龙档案'
      return
    }
    const controller = new AbortController()
    request = controller
    refresh.disabled = true
    status.textContent = '正在读取一条龙任务…'
    try {
      const result = await readQueue({ scriptId: context.scriptId, profile: context.inputs.profile }, controller.signal)
      if (controller.signal.aborted) return
      snapshot = result
      status.textContent = snapshot.tasks.length ? '' : '此档案没有任务'
      render()
      renderSettings()
    } catch (error) {
      if (!controller.signal.aborted) status.textContent = error.message
    } finally {
      if (request === controller && !controller.signal.aborted) {
        request = undefined
        refresh.disabled = false
      }
    }
  }

  void load()
  return {
    update(next) {
      const changed = context.scriptId !== next.scriptId || context.inputs?.profile !== next.inputs?.profile
      context = next
      if (changed) void load()
    },
    dispose() { request?.abort(); element.replaceChildren() },
  }
}
