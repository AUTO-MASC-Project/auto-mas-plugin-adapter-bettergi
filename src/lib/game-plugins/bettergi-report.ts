import type { AdapterTaskEvent, LogObserver, RunNotice, RunResult } from '@auto-mas/plugin-sdk/server/run-lifecycle'
import type { NoticeLevel } from '@auto-mas/plugin-sdk/server/notifications/service'

export type Phase = 'switch' | 'execution' | 'dragon'
type Step = { id: string; label: string; phase: Phase; state: 'started' | 'completed' | 'failed' | 'skipped'; message?: string; warning?: string; fatal?: boolean }

const header = /^\[(\d{1,2}:\d{2}:\d{2}(?:\.\d{1,3})?)\]/u
const progress = /一条龙任务执行:\s*(\d+)\s*\/\s*(\d+)/u
const stepEnd = /^→\s*"[^"]*任务结束"$/u
const taskFailure = /^"?(?:领取邮件|合成树脂|自动秘境|自动首领讨伐|自动幽境危战|自动地脉花|领取尘歌壶奖励|领取每日奖励|领取纪行奖励)"?(?:执行异常|失败)[:：]/u
const taskResult = /任务结果[:：]\s*(Unverified|Partial|Skipped)[，,]/u
const warningHints = ['未匹配到任何战斗脚本', '未能返回主界面', '未找到队伍', 'Sequence contains no elements']
const marker = /^MAS_STEP_(BEGIN|DONE|FAIL|RESIN_END|MISSING_CONFIG|SKIP|DAILY|UNKNOWN):\s*(\S+)\s*(\S*)\s*([^\r\n]*)$/u
const reward = /(?<source>[^：\n]{1,32})：本轮奖励识别结果[ \t　]*(?<body>[^\n]*)$/u
const rewardItem = /(?<name>[^,，\n]+?)\s*[xX×]\s*(?<count>\d+)/gu
const quotes = '"\'“”'
const clip = (text: string, max: number) => text.length > max ? `${text.slice(0, max - 1)}…` : text

export type ReportOptions = {
  taskNames?: string[]
  emit?: (event: AdapterTaskEvent) => void
  notice?: (notice: RunNotice) => void
}

/** Turns BetterGI log lines into a step timeline, drop totals and diagnostic hints. Also used by the host's log observer. */
export class RunReport {
  readonly steps: Step[] = []
  readonly drops = new Map<string, number>()
  readonly hints = new Map<string, string>()
  phase: Phase = 'dragon'
  private current?: Step
  private pendingError = false
  private pendingFatal = false
  private loggerName = ''
  private dragonIndex = 0
  private partyName = ''
  private complete = false
  private roles = ''

  private readonly options: ReportOptions

  constructor(options: ReportOptions = {}) { this.options = options }

  setTaskNames(names: string[]) { this.options.taskNames = names }

  get sequenceDone() { return this.complete }

  setPhase(phase: Phase) {
    this.finishOpen('failed', '运行在步骤完成前结束')
    this.phase = phase
    this.current = undefined
    this.dragonIndex = 0
  }

  /** Records a step the adapter itself performs, such as switching accounts. */
  action(id: string, label: string, state: Step['state'], message?: string) {
    let step = this.steps.findLast(item => item.id === id && item.state === 'started')
    if (!step) this.steps.push(step = { id, label, phase: this.phase, state })
    step.state = state
    if (message) step.message = message
    this.options.emit?.({ id, label, status: state, ...message ? { message: clip(message, 1000) } : {} })
  }

  private begin(id: string, label: string) {
    this.current = { id, label, phase: this.phase, state: 'started' }
    this.steps.push(this.current)
    this.options.emit?.({ id, label, status: 'started' })
  }

  private end(step: Step, state: 'completed' | 'failed' | 'skipped', message?: string) {
    step.state = state
    const text = message ?? (state === 'completed' ? step.warning : undefined)
    if (text) step.message = text
    this.options.emit?.({ id: step.id, label: step.label, status: state, ...text ? { message: clip(text, 1500) } : {} })
    if (this.current === step) this.current = undefined
  }

  finishOpen(state: 'failed' | 'skipped', message: string) {
    for (const step of this.steps) if (step.state === 'started') this.end(step, state, step.message ?? message)
  }

  private warn(step: Step, text: string) {
    step.warning = step.warning ? step.warning.includes(text) ? step.warning : `${step.warning}；${text}` : text
  }

  private hint(key: string, title: string, body: string, level: NoticeLevel, instance?: string) {
    const id = instance === undefined ? key : `${key}:${instance}`
    if (this.hints.has(id)) return
    this.hints.set(id, body)
    this.options.notice?.({ key, instance, level, title, body })
  }

  line(raw: string) {
    const matched = header.exec(raw)
    if (matched) {
      this.loggerName = raw.slice(raw.lastIndexOf(' ') + 1)
      this.pendingError = !!this.current && (raw.includes('[ERR]') || raw.includes('[FTL]'))
      this.pendingFatal = raw.includes('[FTL]') || (raw.includes('[ERR]') && this.loggerName.endsWith('.TaskRunner'))
      if (raw.includes('[FTL]')) this.hint('fatal', 'BetterGI 出现致命错误', 'BetterGI 日志出现 [FTL]，进程可能已崩溃', 'error')
      return
    }
    const line = raw.trim()
    if (!line) return
    this.collect(line)
    if (this.phase === 'execution') this.executionLine(line)
    else if (this.phase === 'dragon') this.dragonLine(line)
  }

  private collect(line: string) {
    if (line.includes('本轮奖励识别结果为空')) return
    const drop = reward.exec(line)
    if (drop?.groups) {
      for (const item of drop.groups.body.matchAll(rewardItem)) {
        const name = item.groups!.name.trim().replace(new RegExp(`^[${quotes}]+|[${quotes}]+$`, 'gu'), '')
        if (name) this.drops.set(name, (this.drops.get(name) ?? 0) + Number(item.groups!.count))
      }
    }
    const party = /尝试切换至队伍:\s*["“]?([^"”\n]+)["”]?\s*$/u.exec(line)
    if (party) this.partyName = party[1].trim()
    const roles = /识别到的队伍角色[:：]\s*"([^"]+)"/u.exec(line)
    if (roles) this.roles = roles[1].trim()
    if (line.includes('未找到队伍') || line.includes('Sequence contains no elements')) {
      if (this.partyName) this.hint('party', '战斗队伍未找到', `战斗队伍“${this.partyName}”在游戏内队伍列表中未找到，请核对账号的队伍配置`, 'warning', this.partyName)
    }
    if (line.includes('未匹配到任何战斗脚本')) {
      this.hint('combat-script', '缺少战斗脚本', `${this.roles ? `队伍“${this.roles}”` : '当前队伍'}在 BetterGI 自动战斗里没有匹配的脚本，进副本后无法开打；请为该队伍配置脚本`, 'warning')
    }
    if (line.includes('未能返回主界面')) {
      this.hint('back-to-main', '未能返回主界面', '切换队伍失败，游戏停在副本或子界面，后续领奖等步骤可能没有完成', 'warning')
    }
    if (line.includes('任务启动失败')) this.hint('task-lock', '任务启动失败', 'BetterGI 任务启动失败，多半是残留进程占用了任务锁', 'error')
    if (line === '一条龙和配置组任务结束') this.complete = true
  }

  private dragonLine(line: string) {
    const start = progress.exec(line)
    if (start) {
      if (this.current) this.end(this.current, this.current.fatal ? 'failed' : 'completed', this.current.fatal ? this.current.message : undefined)
      const index = Number(start[1])
      this.dragonIndex = index
      const label = this.options.taskNames?.[index - 1] ?? `任务 ${index}/${start[2]}`
      this.begin(`dragon-${index}`, label)
      return
    }
    const step = this.current
    if (!step) return
    if (this.pendingError) {
      this.pendingError = false
      this.issue(step, line, this.pendingFatal)
      return
    }
    if (this.loggerName.endsWith('.TaskRunner')) {
      const result = taskResult.exec(line)
      if (result) {
        if (!step.fatal) {
          if (result[1] === 'Skipped') { step.warning = undefined; this.end(step, 'skipped', line) }
          else this.warn(step, line)
        }
        return
      }
    }
    if (stepEnd.test(line) || line === '一条龙和配置组任务结束') {
      if (step.state === 'started') this.end(step, step.fatal ? 'failed' : 'completed', step.fatal ? step.message : undefined)
      return
    }
    if (taskFailure.test(line)) this.issue(step, line, true)
    else if (warningHints.some(hint => line.includes(hint))) this.warn(step, line)
  }

  private issue(step: Step, line: string, fatal: boolean) {
    if (fatal || taskFailure.test(line)) { step.fatal = true; step.message = step.message ?? line; step.warning = undefined }
    else if (warningHints.some(hint => line.includes(hint))) this.warn(step, line)
  }

  private executionLine(line: string) {
    const found = marker.exec(line)
    if (!found) return
    const [, kind, uid, name, rest] = found
    const id = `exec-${uid}`
    const label = name || uid
    const open = this.steps.findLast(step => step.id === id && step.state === 'started')
    if (kind === 'BEGIN') this.begin(id, label)
    else if (kind === 'DONE') { if (open) this.end(open, 'completed') }
    else if (kind === 'RESIN_END') { if (open) this.end(open, 'completed', rest || '树脂已用完') }
    else if (kind === 'FAIL') {
      if (open) this.end(open, 'failed', rest || '执行失败')
      else { this.steps.push({ id, label, phase: this.phase, state: 'failed', message: rest }); this.options.emit?.({ id, label, status: 'failed', message: rest }) }
    } else if (kind === 'MISSING_CONFIG') {
      const message = rest || '必填配置缺失'
      this.hint('missing', '战斗任务未执行', `${label}：${message}`, 'error', uid)
      if (open) this.end(open, 'failed', message)
      else { this.steps.push({ id, label, phase: this.phase, state: 'failed', message }); this.options.emit?.({ id, label, status: 'failed', message }) }
    }
  }

  get failedSteps() { return this.steps.filter(step => step.state === 'failed') }

  result(outcome: 'success' | 'error' | 'cancelled', extra?: string): RunResult | undefined {
    if (!this.steps.length && !this.drops.size && !this.hints.size && outcome === 'success') return undefined
    for (const step of this.steps) if (step.state === 'started') this.end(step, 'failed', outcome === 'cancelled' ? '已取消' : '运行在步骤完成前结束')
    const failed = this.failedSteps
    const done = this.steps.filter(step => step.state === 'completed').length
    const result: RunResult = {
      outcome: outcome === 'error' ? 'failed' : outcome === 'cancelled' || failed.length || [...this.hints.keys()].some(key => key.startsWith('missing:')) ? 'incomplete' : 'completed',
      fields: { 完成步骤: done, 失败步骤: failed.length },
      sections: [],
    }
    const names = failed.map(step => step.label)
    result.summary = clip([
      this.steps.length ? `共 ${this.steps.length} 步，完成 ${done} 步${failed.length ? `，失败 ${failed.length} 步（${names.slice(0, 5).join('、')}）` : ''}` : '',
      this.drops.size ? `掉落 ${this.drops.size} 种` : '', extra ?? '',
    ].filter(Boolean).join('；') || (outcome === 'success' ? '已完成' : '未完成'), 1000)
    const stateText = { completed: '完成', failed: '失败', skipped: '跳过', started: '未完成' } as const
    if (this.steps.length) result.sections!.push({ title: '分步报告', rows: this.steps.slice(0, 200).map(step => ({
      label: clip(step.label, 100), value: clip(`${stateText[step.state]}${step.message ?? step.warning ? `：${step.message ?? step.warning}` : ''}`, 500),
    })) })
    if (this.drops.size) result.sections!.push({ title: '掉落统计', rows: [...this.drops].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 200)
      .map(([label, value]) => ({ label: clip(label, 100), value })) })
    if (this.hints.size) result.sections!.push({ title: '运行提示', rows: [...this.hints.values()].slice(0, 20).map((value, index) => ({ label: `提示 ${index + 1}`, value: clip(value, 500) })) })
    if (!result.sections!.length) delete result.sections
    return result
  }
}

/** The host feeds every logged line here and asks once at the end. Step names fall back to numbers without the profile. */
export function betterGiObserver(): LogObserver {
  const report = new RunReport()
  let phase: Phase = 'dragon'
  return {
    line(text) {
      if (text.includes('MAS_PLAN_BEGIN')) report.setPhase(phase = 'execution')
      else if (phase === 'execution' && /MAS_PLAN_(?:DONE|FAIL)/u.test(text)) report.setPhase(phase = 'dragon')
      report.line(text)
    },
    finish: outcome => report.result(outcome),
  }
}
