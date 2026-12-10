import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, win32 } from 'node:path'
import { decide } from './decide.mjs'

const POLL_MS = 60_000
// After a switch Orca needs a moment to read the new account; never switch twice in a row.
const COOLDOWN_MS = 10 * 60_000
// Extra usage that keeps rising is one episode: tell once, and again only after this long without a rise.
const SPEND_QUIET_MS = 30 * 60_000
const STATUS_ID = 'usage'
// Orca restarts the running Claude sessions seconds after a switch. The plugin looks for them this
// often, this many times; past that it types nothing.
const RESTART_POLL_MS = 3_000
const RESTART_POLLS = 20
// Typed into a restarted session. A constant: nothing read from Orca (titles, labels) reaches a terminal.
const CONTINUE_TEXT = 'Continue where you left off. Orca restarted this session to switch Claude accounts, so your last step may not have finished.'

export function orcaBin({
  platform = process.platform,
  resourcesPath = process.resourcesPath,
  execPath = process.execPath,
  exists = existsSync,
} = {}) {
  if (platform === 'win32') {
    const resources = resourcesPath ?? win32.join(win32.dirname(execPath), 'resources')
    const bundled = win32.join(resources, 'bin', 'orca.exe')
    return exists(bundled) ? bundled : 'orca.exe'
  }

  // The macOS bundle and usual Unix install locations, then PATH.
  const candidates = [
    join(dirname(execPath), '..', 'Resources', 'bin', 'orca'),
    '/usr/local/bin/orca',
    join(homedir(), '.local', 'bin', 'orca'),
  ]
  return candidates.find((path) => exists(path)) ?? 'orca'
}

function runOrca(args) {
  return new Promise((resolve, reject) => {
    execFile(orcaBin(), [...args, '--json'], { timeout: 20_000 }, (error, stdout) => {
      let reply = null
      try {
        reply = JSON.parse(stdout)
      } catch {
        // fall through: report the process error, or the unreadable output
      }
      if (reply?.ok) return resolve(reply.result)
      reject(new Error(reply?.error?.message ?? error?.message ?? 'unreadable reply from the orca CLI'))
    })
  })
}

// Everything the plugin does to Orca. Tests replace them so they never reach the real CLI.
export const io = {
  listAccounts: () => runOrca(['account', 'list']),
  selectAccount: (id) => runOrca(['account', 'select', '--agent', 'claude', '--account', id]),
  listAgents: async () => (await runOrca(['agent', 'list'])).agents,
  listTerminals: async () => (await runOrca(['terminal', 'list', '--limit', '1000'])).terminals,
  sendText: (handle, text) => runOrca(['terminal', 'send', '--terminal', handle, '--text', text, '--enter']),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
}

// How `orca agent list` names the pane of a terminal.
const paneOf = (terminal) => `${terminal.tabId}:${terminal.leafId}`

let timer = null

export default function activate(orca) {
  let inflight = null
  let lastSwitchAt = -Infinity
  let warnedExhausted = false
  // The default login ran out: seen at the threshold, and not active with room since. Only then does
  // the plugin go back to it, so a switch you make by hand while it has room is left alone.
  // shortcut: kept in memory, so a restart forgets it and skips that return; persist it if that hurts.
  let homeRanOut = false
  const spentBefore = new Map()
  const lastRiseAt = new Map()

  const notify = (title, body) => orca.host.call('notifications.show', { title, body })
  const status = (fields) => orca.host.call('statusBar.update', { id: STATUS_ID, ...fields })

  // Extra usage only moves while an account is past its limits, on whichever account a session runs:
  // a rise since the last reading means money is being spent now. The first reading only sets the baseline.
  async function watchSpending(d, now) {
    for (const account of [d.active, ...d.others]) {
      if (!account.extra) continue
      const before = spentBefore.get(account.id)
      spentBefore.set(account.id, account.extra.spent)
      if (before === undefined || account.extra.spent <= before) continue
      const lastRise = lastRiseAt.get(account.id) ?? -Infinity
      lastRiseAt.set(account.id, now)
      if (now - lastRise >= SPEND_QUIET_MS) {
        await notify(`${account.label} is spending extra usage`, `${extraText(account.extra)} this month. It is past its 5-hour or weekly limit.`)
      }
    }
  }

  // The Claude agents working right now: their pane, and the terminal process each runs in.
  async function workingPanes() {
    try {
      const [agents, terminals] = await Promise.all([io.listAgents(), io.listTerminals()])
      const working = new Set(agents.filter((a) => a.agent === 'claude' && a.kind === 'terminal' && a.state === 'working').map((a) => a.paneKey))
      return new Map(terminals.filter((t) => t.incarnationId && working.has(paneOf(t))).map((t) => [paneOf(t), t.incarnationId]))
    } catch (error) {
      orca.log(`could not list the working agents: ${error.message}`)
      return new Map()
    }
  }

  // Orca restarts each running Claude session on the new account (`claude --resume`) and leaves it
  // waiting for input. Types the continue message into the panes of `before`, once each, and only
  // into a new process that reported idle on two checks in a row: the old one is never typed into.
  async function continueWorking(before) {
    const total = before.size
    const moved = new Set()
    let sent = 0
    let idle = new Set()
    for (let i = 0; i < RESTART_POLLS && before.size; i++) {
      await io.sleep(RESTART_POLL_MS)
      let agents, terminals
      try {
        ;[agents, terminals] = await Promise.all([io.listAgents(), io.listTerminals()])
      } catch (error) {
        orca.log(`could not look for the restarted sessions: ${error.message}`)
        continue
      }
      const done = new Set(agents.filter((a) => a.state === 'done').map((a) => a.paneKey))
      const fresh = terminals.filter((t) => before.has(paneOf(t)) && before.get(paneOf(t)) !== t.incarnationId)
      for (const t of fresh) moved.add(paneOf(t))
      const restarted = fresh.filter((t) => done.has(paneOf(t)))
      for (const t of restarted.filter((t) => idle.has(t.incarnationId))) {
        before.delete(paneOf(t))
        try {
          await io.sendText(t.handle, CONTINUE_TEXT)
          sent++
        } catch (error) {
          orca.log(`could not tell a restarted session to continue: ${error.message}`)
        }
      }
      idle = new Set(restarted.map((t) => t.incarnationId))
    }
    // Orca's default only restarts idle sessions: a busy one stays on the old account until told otherwise.
    const told = [`Typed the continue message into ${sent} of ${total} working agents.`]
    if (moved.size < total) told.push(`${total - moved.size} kept running on the old account: to have Orca move them, set "When you switch accounts while Claude is running in terminals" to "Always restart" in its settings.`)
    if (sent < moved.size) told.push(`${moved.size - sent} restarted but did not take the message: look at them.`)
    orca.log(told.join(' '))
    return told.join(' ')
  }

  async function run() {
    const threshold = Number(await orca.settings.get('threshold')) || 90
    const systemLabel = String((await orca.settings.get('systemLabel')) ?? '').trim()
    const returnToDefault = (await orca.settings.get('returnToDefault')) !== false
    const continueAfterSwitch = (await orca.settings.get('continueAfterSwitch')) !== false
    const now = io.now()
    let d
    try {
      d = decide(await io.listAccounts(), { threshold, now, systemLabel, returnHome: returnToDefault && homeRanOut })
    } catch (error) {
      orca.log(`could not read Orca accounts: ${error.message}`)
      await status({ text: 'Claude ?', tone: 'danger', tooltip: `Claude Auto-switch could not read Orca's accounts: ${error.message}` })
      return `Could not read Orca's accounts: ${error.message}`
    }

    const home = [d.active, ...d.others].find((account) => account.id === 'system')
    if (home?.used >= threshold) homeRanOut = true
    else if (home === d.active && home.used !== null) homeRanOut = false

    await watchSpending(d, now)

    if (d.action === 'switch' && now - lastSwitchAt >= COOLDOWN_MS) {
      const working = continueAfterSwitch ? await workingPanes() : new Map()
      try {
        await io.selectAccount(d.to.id)
      } catch (error) {
        orca.log(`could not switch to ${d.to.label}: ${error.message}`)
        await notify('Claude Auto-switch could not switch', `${d.to.label}: ${error.message}`)
        return `Could not switch to ${d.to.label}: ${error.message}`
      }
      lastSwitchAt = now
      warnedExhausted = false
      const message = d.back
        ? `${d.to.label} has room again: it is at ${d.to.used}% (threshold ${threshold}%). ${d.active.label} was at ${d.active.used}%.`
        : `${d.active.label} reached ${d.active.used}% (threshold ${threshold}%). ${d.to.label} is at ${d.to.used}%.`
      await notify(`Claude switched ${d.back ? 'back ' : ''}to ${d.to.label}`, message)
      await status({ text: `${d.to.label} ${d.to.used}%`, tone: 'neutral', tooltip: tooltip(d, d.to.id) })
      if (!working.size) return `Switched to ${d.to.label}. ${message}`
      const told = await continueWorking(working)
      await notify('Claude Auto-switch', told)
      return `Switched to ${d.to.label}. ${message} ${told}`
    }

    if (d.action === 'exhausted' && !warnedExhausted) {
      warnedExhausted = true
      const next = d.active.extra
        ? `Past the limit it spends extra usage: ${extraText(d.active.extra)} so far this month.`
        : 'It has no extra usage, so Claude stops at the limit until the window resets.'
      await notify('Every Claude account is near its limit', `${d.active.label} is at ${d.active.used}% and no other account in Orca is under ${threshold}%. ${next}`)
    }
    if (d.action === 'stay') warnedExhausted = false

    await status(statusFields(d))
    return summary(d)
  }

  // A press on the status bar while the poll runs shares that run instead of starting another.
  function check() {
    inflight ??= run().finally(() => {
      inflight = null
    })
    return inflight
  }

  orca.commands.register('check', () => check())
  clearInterval(timer)
  timer = setInterval(() => void check(), POLL_MS)
  void check()
}

export function deactivate() {
  clearInterval(timer)
  timer = null
}

function percent(used) {
  return used === null ? 'no reading' : `${used}%`
}

function money(amount, currency) {
  if (!currency) return String(Math.round(amount))
  try {
    return new Intl.NumberFormat('en', { style: 'currency', currency, maximumFractionDigits: 0 }).format(amount)
  } catch {
    return `${Math.round(amount)} ${currency}`
  }
}

function extraText(extra) {
  const spent = money(extra.spent, extra.currency)
  return extra.limit === null ? `${spent} spent` : `${spent} of ${money(extra.limit, extra.currency)} spent`
}

function tooltip(d, activeId = d.active.id) {
  const rows = [d.active, ...d.others].map((a) => {
    const extra = a.extra ? ` · extra ${extraText(a.extra)}` : ''
    return `${a.label}: ${percent(a.used)}${extra}${a.id === activeId ? ' (active)' : ''}`
  })
  return [`Switches at ${d.threshold}% of the 5-hour or weekly window.`, ...rows].join('\n')
}

function statusFields(d) {
  if (d.action === 'wait') return { text: `${d.active.label} …`, tone: 'neutral', tooltip: `Waiting for Orca to read ${d.active.label}.\n${tooltip(d)}` }
  const tone = d.active.used >= d.threshold ? 'danger' : d.active.used >= d.threshold - 15 ? 'warning' : 'neutral'
  return { text: `${d.active.label} ${d.active.used}%`, tone, tooltip: tooltip(d) }
}

function summary(d) {
  if (d.action === 'wait') return `Waiting for Orca to read ${d.active.label}.`
  if (d.action === 'exhausted') return `${d.active.label} is at ${d.active.used}% and no other account is under ${d.threshold}%.`
  if (d.action === 'switch') return `${d.active.label} is at ${d.active.used}%; a switch was made less than 10 minutes ago, so it waits.`
  return `${d.active.label} is at ${d.active.used}% (switches at ${d.threshold}%).`
}
