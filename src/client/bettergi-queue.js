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

const sectionOrder = ['日常奖励', '秘境', '首领讨伐']
const sectionHints = {
  日常奖励: '合成树脂、冒险家协会和每日奖励使用的地区与队伍。',
  秘境: '自动秘境的目标、队伍和树脂保留。',
  首领讨伐: '首领讨伐的目标、次数和树脂使用。',
}

export function mount(element, initialContext) {
  let context = initialContext
  let snapshot
  let request
  let tasks = []
  let patch = {}
  let invalid = false
  let loading = false
  let message = ''

  // Hosts older than the field kit only get a notice, the adapter itself keeps working.
  if (typeof context.render !== 'function') {
    element.textContent = '请将 AUTO-MASC 更新到支持字段组件的版本后编辑一条龙队列。'
    return { update(next) { context = next }, dispose() { element.replaceChildren() } }
  }

  function emit() {
    if (!snapshot || invalid) { context.onChange(''); return }
    const changed = Object.keys(patch).length ? { patch } : {}
    context.onChange(JSON.stringify({ revision: snapshot.revision, tasks: tasks.map(({ id, enabled }) => ({ id, enabled })), ...changed }))
  }

  function settingBlocks() {
    const settings = snapshot?.settings ?? []
    const sections = [...new Set([...sectionOrder, ...settings.map(field => field.section ?? '其他')])]
    return sections.flatMap(section => {
      const fields = settings.filter(field => (field.section ?? '其他') === section)
      if (!fields.length) return []
      return [{
        type: 'fields', title: section, description: sectionHints[section], collapsed: section !== sectionOrder[0],
        fields: fields.map(field => ({
          key: field.key, label: field.label, kind: field.kind, options: field.options, hint: field.hint,
          ...(field.kind === 'number' ? { min: field.min, max: field.max ?? 2147483647 } : {}),
          ...(field.kind === 'text' && !field.options ? { maxLength: 160 } : {}),
        })),
        values: Object.fromEntries(fields.map(field => [field.key, patch[field.key] ?? field.value])),
        onChange(values, valid) {
          for (const field of fields) {
            if (values[field.key] === field.value) delete patch[field.key]
            else patch[field.key] = values[field.key]
          }
          invalid = !valid
          emit()
        },
      }]
    })
  }

  function render() {
    const refreshable = Boolean(context.scriptId && context.inputs?.profile)
    const blocks = []
    if (message) blocks.push({ type: 'notice', text: message, tone: snapshot || loading ? 'info' : 'warning' })
    if (snapshot?.tasks.length) {
      blocks.push({
        type: 'task-list', description: '拖动或用箭头调整顺序，关闭的任务不会执行。',
        items: tasks.map(task => ({ id: task.id, label: task.name, enabled: task.enabled })),
        onChange(items) {
          const byId = new Map(tasks.map(task => [task.id, task]))
          tasks = items.map(item => ({ ...byId.get(item.id), enabled: item.enabled }))
          emit()
        },
      })
    }
    blocks.push(...settingBlocks())
    blocks.push({ type: 'actions', items: [{ label: '重新读取档案', onClick: () => void load(), disabled: !refreshable || loading, loading }] })
    context.render({ blocks })
  }

  async function load() {
    request?.abort()
    context.onChange('')
    snapshot = undefined
    tasks = []
    patch = {}
    invalid = false
    if (!context.scriptId || !context.inputs?.profile) {
      message = '请选择一条龙档案'
      render()
      return
    }
    const controller = new AbortController()
    request = controller
    loading = true
    message = '正在读取一条龙任务…'
    render()
    try {
      const result = await readQueue({ scriptId: context.scriptId, profile: context.inputs.profile }, controller.signal)
      if (controller.signal.aborted) return
      snapshot = result
      tasks = snapshot.tasks.map(task => ({ ...task }))
      message = snapshot.tasks.length ? '' : '此档案没有任务'
    } catch (error) {
      if (controller.signal.aborted) return
      message = error.message
    } finally {
      if (request === controller) {
        request = undefined
        loading = false
        render()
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
    dispose() { request?.abort(); context.render(undefined); element.replaceChildren() },
  }
}
