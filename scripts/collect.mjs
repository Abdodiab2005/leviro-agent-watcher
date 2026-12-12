// Reads the usage records the delegate agents keep on this machine and the
// relay processes running now, and prints one JSON snapshot on stdout.
// Every reader is read-only and fails soft: a missing CLI gives a note.
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, delimiter, join } from 'node:path'

import { listProcesses, parseRelay } from './platform.mjs'

const HOME = homedir()
const CODEX_HOME = process.env.CODEX_HOME || join(HOME, '.codex')
const NOW = Date.now()
const HOUR = 3_600_000
const TAIL_BYTES = 1_048_576
const eventId = key => createHash('sha256').update(key).digest('hex').slice(0, 32)

function tail(path, bytes = TAIL_BYTES) {
  const fd = openSync(path, 'r')
  try {
    const size = fstatSync(fd).size
    const start = Math.max(0, size - bytes)
    const buffer = Buffer.alloc(size - start)
    readSync(fd, buffer, 0, buffer.length, start)
    return buffer.toString('utf8')
  } finally {
    closeSync(fd)
  }
}

function list(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
}

function mtime(path) {
  try {
    return statSync(path).mtimeMs
  } catch {
    return 0
  }
}

function windowLabel(minutes) {
  if (minutes === 300) return '5h'
  if (minutes === 10080) return 'week'
  return minutes % 1440 === 0 ? `${minutes / 1440}d` : `${Math.round(minutes / 60)}h`
}

// Codex answers its own limits live: `codex app-server` speaks JSON-RPC on
// stdio, and `account/rateLimits/read` returns the 5-hour and weekly windows
// for the signed-in account, plus the plan. The rollout logs are a fallback
// only, because they hold the reading of the last model call: hours old, and
// from whichever session wrote last.
const CACHE = join(process.env.XDG_CACHE_HOME || join(HOME, '.cache'), 'agent-watch')
const PLAN_NAMES = { prolite: 'Pro Lite', promax: 'Pro Max', edu_plus: 'Edu Plus', edu_pro: 'Edu Pro', sci_plus: 'Sci Plus' }

function planName(plan) {
  if (typeof plan !== 'string' || plan === '' || plan === 'unknown') return undefined
  return PLAN_NAMES[plan] ?? plan.charAt(0).toUpperCase() + plan.slice(1).replace(/_/g, ' ')
}

function codexRpc(timeoutMs = 12_000) {
  return new Promise((resolve, reject) => {
    const child = spawn('codex', ['app-server'], {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...process.env, PATH: `${process.env.PATH ?? ''}${delimiter}${join(HOME, '.local', 'bin')}` },
      shell: process.platform === 'win32',
      windowsHide: true,
    })
    let buffer = ''
    const timer = setTimeout(() => finish(new Error('codex app-server did not answer')), timeoutMs)
    function finish(error, value) {
      clearTimeout(timer)
      child.kill()
      error ? reject(error) : resolve(value)
    }
    child.on('error', finish)
    child.on('exit', () => finish(new Error('codex app-server exited')))
    child.stdout.on('data', chunk => {
      buffer += chunk
      let at
      while ((at = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, at)
        buffer = buffer.slice(at + 1)
        if (!line.includes('"id":2')) continue
        try {
          const message = JSON.parse(line)
          if (message.error) finish(new Error(String(message.error.message ?? 'rate-limit read refused').slice(0, 80)))
          else finish(undefined, message.result)
        } catch {
          // Not the reply: wait for the next line.
        }
      }
    })
    const send = message => child.stdin.write(`${JSON.stringify(message)}\n`)
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'agent-watch', title: 'agent-watch', version: '0.5.0' } } })
    send({ method: 'initialized' })
    send({ id: 2, method: 'account/rateLimits/read' })
  })
}

async function codexLive(isBusy) {
  if (process.env.AGENT_WATCH_CODEX_LIVE === '0') throw new Error('live read switched off')
  const cachePath = join(CACHE, 'codex-live.json')
  const maxAgeMs = isBusy ? 45_000 : 90_000
  if (NOW - mtime(cachePath) < maxAgeMs) return JSON.parse(readFileSync(cachePath, 'utf8'))
  const result = await codexRpc()
  if (!result?.rateLimits) throw new Error('codex answered no rate limits')
  mkdirSync(CACHE, { recursive: true })
  writeFileSync(cachePath, JSON.stringify(result))
  return result
}

function codexWindows(snapshot, prefix) {
  const windows = []
  for (const one of [snapshot?.primary, snapshot?.secondary]) {
    if (!one) continue
    const minutes = one.windowDurationMins ?? one.window_minutes
    const resetsAtSec = one.resetsAt ?? one.resets_at
    const resetsAt = resetsAtSec ? resetsAtSec * 1000 : undefined
    const hasReset = resetsAt !== undefined && resetsAt < NOW
    windows.push({
      label: `${prefix}${windowLabel(minutes)}`,
      percentUsed: hasReset ? 0 : (one.usedPercent ?? one.used_percent),
      resetsAt: hasReset ? undefined : resetsAt,
      windowMs: minutes ? minutes * 60_000 : undefined,
    })
  }
  return windows
}

// Fallback: the newest reading of each window across the latest rollout logs.
// A newer window has a later `resets_at`, so that, not the file's age, picks it.
function codexFromLogs(row) {
  const root = join(CODEX_HOME, 'sessions')
  if (!existsSync(root)) return { ...row, note: 'no ~/.codex/sessions' }
  const files = []
  for (let back = 0; back < 8; back += 1) {
    const day = new Date(NOW - back * 24 * HOUR)
    const dir = join(root, String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, '0'), String(day.getDate()).padStart(2, '0'))
    for (const entry of list(dir)) {
      if (entry.isFile() && entry.name.endsWith('.jsonl')) files.push({ path: join(dir, entry.name), mtimeMs: mtime(join(dir, entry.name)) })
    }
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs)
  const best = [undefined, undefined]
  for (const file of files.slice(0, 12)) {
    const lines = tail(file.path).split('\n')
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      if (!lines[i].includes('"rate_limits":{')) continue
      try {
        const event = JSON.parse(lines[i])
        const limits = event.payload?.rate_limits
        if (!limits) continue
        const at = Date.parse(event.timestamp) || file.mtimeMs
        ;[limits.primary, limits.secondary].forEach((one, slot) => {
          if (!one) return
          const mine = { one, at, plan: limits.plan_type }
          const held = best[slot]
          if (held === undefined || (one.resets_at ?? 0) > (held.one.resets_at ?? 0) || ((one.resets_at ?? 0) === (held.one.resets_at ?? 0) && at > held.at)) best[slot] = mine
        })
        break
      } catch {
        // A line cut by the tail read: try the one before it.
      }
    }
  }
  const found = best.filter(Boolean)
  if (found.length === 0) return { ...row, note: 'no rate-limit reading in the last 8 days' }
  const age = NOW - Math.max(...found.map(one => one.at))
  return {
    ...row,
    plan: planName(found.find(one => one.plan)?.plan) ?? codexPlanFromLogin(),
    windows: codexWindows({ primary: best[0]?.one, secondary: best[1]?.one }, ''),
    note: `from session logs, ${Math.round(age / 60_000)} min old; live read failed`,
  }
}

// The plan claim of the login token: decoded here, never printed.
function codexPlanFromLogin() {
  try {
    const token = JSON.parse(readFileSync(join(CODEX_HOME, 'auth.json'), 'utf8')).tokens?.id_token
    const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'))
    return planName(claims['https://api.openai.com/auth']?.chatgpt_plan_type)
  } catch {
    return undefined
  }
}

async function codex(runs) {
  const row = { id: 'codex', name: 'Codex', windows: [] }
  row.lastActiveAt = mtime(join(CODEX_HOME, 'history.jsonl')) || undefined
  let live
  try {
    live = await codexLive(runs.some(run => run.agent === 'codex'))
  } catch (error) {
    return { ...codexFromLogs(row), liveError: String(error?.message ?? error).slice(0, 60) }
  }
  const main = live.rateLimitsByLimitId?.codex ?? live.rateLimits
  const windows = codexWindows(main, '')
  for (const [id, other] of Object.entries(live.rateLimitsByLimitId ?? {})) {
    if (id === (main.limitId ?? 'codex')) continue
    windows.push(...codexWindows(other, `${other.limitName ?? id} `))
  }
  const credits = main.credits?.unlimited ? 'unlimited credits' : main.credits?.hasCredits ? `credits ${main.credits.balance}` : undefined
  const resets = live.rateLimitResetCredits?.availableCount
  const notes = [
    main.rateLimitReachedType ? `limit reached: ${String(main.rateLimitReachedType).replace(/_/g, ' ')}` : undefined,
    credits,
    resets > 0 ? `${resets} free reset${resets === 1 ? '' : 's'} available` : undefined,
  ].filter(Boolean)
  return {
    ...row,
    plan: planName(main.planType) ?? codexPlanFromLogin(),
    windows,
    isBlocked: Boolean(main.rateLimitReachedType) || live.ordinaryUsageAllowed === false || undefined,
    note: notes.length > 0 ? notes.join(' · ') : undefined,
  }
}

// `agy -p /usage --output-format json` prints agy's own quota summary: per
// model group, a 5-hour and a weekly bucket with the fraction left. It takes
// about 4 s, so its answer is cached; a running agy relay shortens the cache.
const GROUP_LABELS = { 'Gemini Models': 'Gemini', 'Claude and GPT models': 'Claude/GPT', 'Gemini 4 Argon': 'Argon' }

function agyUsage(isBusy) {
  const cachePath = join(CACHE, 'agy-usage.json')
  const maxAgeMs = isBusy ? 60_000 : 5 * 60_000
  if (NOW - mtime(cachePath) < maxAgeMs) return JSON.parse(readFileSync(cachePath, 'utf8'))

  mkdirSync(CACHE, { recursive: true })
  const logPath = join(CACHE, 'agy-usage.log')
  try {
    const out = execFileSync('agy', ['-p', '/usage', '--output-format', 'json', '--log-file', logPath], {
      encoding: 'utf8',
      timeout: 30_000,
      env: { ...process.env, PATH: `${process.env.PATH ?? ''}${delimiter}${join(HOME, '.local', 'bin')}` },
      windowsHide: true,
    })
    const groups = JSON.parse(out).command?.data?.groups
    if (!Array.isArray(groups)) throw new Error('agy /usage answered no quota groups')
    writeFileSync(cachePath, JSON.stringify(groups))
    return groups
  } finally {
    rmSync(logPath, { force: true })
  }
}

function antigravity(runs) {
  const row = { id: 'agy', name: 'Antigravity', windows: [] }
  const root = join(HOME, '.gemini', 'antigravity-cli')
  if (!existsSync(root)) return { ...row, note: 'no ~/.gemini/antigravity-cli' }
  row.lastActiveAt = Math.max(mtime(join(root, 'history.jsonl')), mtime(join(root, 'conversations'))) || undefined

  const groups = agyUsage(runs.some(run => run.agent === 'agy'))
  for (const group of groups) {
    const name = GROUP_LABELS[group.name] ?? group.name
    const buckets = [...(group.buckets ?? [])].sort((a, b) => (a.window === '5h' ? 0 : 1) - (b.window === '5h' ? 0 : 1))
    for (const bucket of buckets) {
      if (bucket.disabled || typeof bucket.remaining_fraction !== 'number') continue
      const resetsAt = bucket.reset_time ? Date.parse(bucket.reset_time) : undefined
      row.windows.push({
        label: `${name} ${bucket.window === 'weekly' ? 'week' : bucket.window}`,
        percentUsed: Math.round((1 - bucket.remaining_fraction) * 1000) / 10,
        resetsAt: resetsAt !== undefined && resetsAt > NOW ? resetsAt : undefined,
      })
    }
  }
  return row
}

// Grok keeps its allowance on xAI's server. The billing endpoint the Grok CLI
// calls answers for the login token in ~/.grok/auth.json. The token stays in
// this process: it is sent only to xAI and never printed. Since Grok Build
// 1.0.10x the answer for a free account carries no usage percent, only the
// period and the on-demand fields; the CLI says the limit was reached only
// when a run hits it. So a percent is drawn when the endpoint sends one, and
// otherwise a relay that failed on the limit marks Grok as at its limit for
// GROK_LIMIT_MS. The grok CLI owns the refresh token, so a login that expired
// is refreshed by running `grok` once.
const GROK_BILLING = 'https://cli-chat-proxy.grok.com/v1/billing?format=credits'
const PERIOD_LABELS = { USAGE_PERIOD_TYPE_WEEKLY: 'week', USAGE_PERIOD_TYPE_MONTHLY: 'month' }
const GROK_LIMIT = /usage limit|rate limit|limit for now|too many requests|resource-exhausted/i
// xAI's free tier answers the limit in bursts (a run works, the next is refused), so a refusal marks Grok for half an hour only.
const GROK_LIMIT_MS = 30 * 60_000

async function grokBilling(isBusy) {
  const cachePath = join(CACHE, 'grok-billing.json')
  const maxAgeMs = isBusy ? 2 * 60_000 : 5 * 60_000
  if (NOW - mtime(cachePath) < maxAgeMs) return { config: JSON.parse(readFileSync(cachePath, 'utf8')) }

  const auth = JSON.parse(readFileSync(join(HOME, '.grok', 'auth.json'), 'utf8'))
  const entry = Object.values(auth).find(one => typeof one?.key === 'string')
  if (entry === undefined) return { note: 'not logged in; run grok login' }
  if (Date.parse(entry.expires_at) < NOW) return { note: 'login expired; run grok once to refresh it' }

  const response = await fetch(GROK_BILLING, {
    headers: { authorization: `Bearer ${entry.key}`, accept: 'application/json' },
    signal: AbortSignal.timeout(10_000),
  })
  if (response.status === 401 || response.status === 403) return { note: 'login refused; run grok once to refresh it' }
  if (!response.ok) return { note: `billing answered HTTP ${response.status}` }
  const config = (await response.json()).config
  if (config === undefined || typeof config !== 'object') return { note: 'billing answered no usage record' }
  mkdirSync(CACHE, { recursive: true })
  writeFileSync(cachePath, JSON.stringify(config))
  return { config }
}

// The newest grok relay result in the default relay folder or the marker the
// relays this collector watched left: did it end on the usage limit?
function grokLimitHit() {
  let newest = readJson(join(CACHE, 'grok-limit.json'), undefined)
  for (const entry of list(RELAY_TMP)) {
    const result = readJson(join(RELAY_TMP, entry.name, 'result.json'), undefined)
    if (result?.tool !== 'grok') continue
    const at = Date.parse(result.finishedAt)
    if (newest === undefined || at > newest.at) {
      newest = { at, isLimit: result.status !== 'completed' && GROK_LIMIT.test(String(result.stderrTail ?? '')) }
    }
  }
  return newest?.isLimit && NOW - newest.at < GROK_LIMIT_MS ? newest : undefined
}

async function grok(runs) {
  const row = { id: 'grok', name: 'Grok', windows: [] }
  const root = join(HOME, '.grok', 'sessions')
  let last = 0
  for (const project of list(root)) {
    if (!project.isDirectory()) continue
    for (const session of list(join(root, project.name))) {
      if (session.isDirectory()) last = Math.max(last, mtime(join(root, project.name, session.name, 'summary.json')))
    }
  }
  row.lastActiveAt = last || undefined
  if (!existsSync(join(HOME, '.grok', 'auth.json'))) return { ...row, note: 'no ~/.grok/auth.json' }

  const { config, note } = await grokBilling(runs.some(run => run.agent === 'grok'))
  const hit = grokLimitHit()
  if (config === undefined) {
    return hit === undefined
      ? { ...row, note }
      : { ...row, isBlocked: true, windows: [{ label: 'quota', percentUsed: 100 }], note: `limit reached ${span(NOW - hit.at)} ago; ${note}` }
  }
  const end = Date.parse(config.currentPeriod?.end ?? config.billingPeriodEnd)
  const start = Date.parse(config.currentPeriod?.start ?? config.billingPeriodStart)
  const label = PERIOD_LABELS[config.currentPeriod?.type] ?? 'period'
  if (typeof config.creditUsagePercent === 'number') {
    row.windows.push({
      label,
      percentUsed: config.creditUsagePercent,
      resetsAt: end > NOW ? end : undefined,
      windowMs: end > start ? end - start : undefined,
    })
    return row
  }
  if (hit !== undefined) {
    return {
      ...row,
      plan: 'Free',
      isBlocked: true,
      windows: [{ label: 'quota', percentUsed: 100 }],
      note: `free plan limit reached ${span(NOW - hit.at)} ago`,
    }
  }
  return { ...row, note: `no usage meter on this plan; the limit shows once a run hits it${end > NOW ? ` (period resets in ${span(end - NOW)})` : ''}` }
}

// The agents this machine can delegate to: each `<agent>-delegate` skill
// folder (Claude's or the shared agents folder) names one, and the agent's CLI
// on PATH says whether it can run. Without any skill folder found (an
// unusual install), the three agents with a limit reader are assumed.
const CONFIG = join(HOME, '.config', 'agent-watch', 'config.json')
const AGENT_NAMES = { codex: 'Codex', agy: 'Antigravity', grok: 'Grok', opencode: 'OpenCode' }
const READABLE = ['codex', 'agy', 'grok']

function hasCommand(name) {
  const dirs = [...(process.env.PATH ?? '').split(delimiter), join(HOME, '.local', 'bin'), join(HOME, '.opencode', 'bin'), join(HOME, '.grok', 'bin')]
  const names = process.platform === 'win32' ? ['', '.exe', '.cmd', '.bat'].map(ext => `${name}${ext}`) : [name]
  return dirs.some(dir => dir !== '' && names.some(one => existsSync(join(dir, one))))
}

function findDelegates() {
  const ids = new Set()
  for (const root of [join(HOME, '.claude', 'skills'), join(HOME, '.agents', 'skills')]) {
    for (const entry of list(root)) {
      const match = /^([a-z][a-z0-9]*)-delegate$/.exec(entry.name)
      if (match !== null && existsSync(join(root, entry.name, 'SKILL.md'))) ids.add(match[1])
    }
  }
  if (ids.size === 0) READABLE.forEach(id => ids.add(id))
  const rank = id => (Object.keys(AGENT_NAMES).indexOf(id) + 1 || 99)
  return [...ids].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b)).map(id => ({ id, name: AGENT_NAMES[id] ?? id, hasCli: hasCommand(id) }))
}

// Each delegate skill runs `<agent>-delegate/scripts/relay.mjs` until its
// implementer ends, so a live relay process is a running task. Its
// `--out-dir` (by default a fresh folder under <tmp>/delegate-relay) gets
// the run's files and, at the end, result.json.
const RELAY_TMP = join(tmpdir(), 'delegate-relay')

function defaultOutDir(cwd, startedAt) {
  const prefix = `${basename(cwd)}-`
  return list(RELAY_TMP)
    .filter(entry => entry.isDirectory() && entry.name.startsWith(prefix))
    .map(entry => join(RELAY_TMP, entry.name))
    .filter(path => mtime(path) >= startedAt - 10_000)
    .sort((a, b) => mtime(b) - mtime(a))[0]
}

function runs() {
  const found = []
  for (const proc of listProcesses(NOW)) {
    const relay = parseRelay(proc.command)
    if (relay === undefined) continue
    found.push({
      pid: proc.pid,
      agent: relay.agent,
      repo: basename(relay.cwd) || '?',
      brief: basename(relay.brief),
      startedAt: proc.startedAt,
      isReadOnly: relay.isReadOnly,
      cwd: relay.cwd,
      outDir: relay.outDir ?? defaultOutDir(relay.cwd, proc.startedAt),
      model: relay.model,
    })
  }
  return found.sort((a, b) => a.startedAt - b.startedAt)
}

// The newest change a run made: a file in its out-dir (the implementer's
// event log grows there) or a file git reports changed in its repository.
function progressAt(run) {
  let last = run.startedAt
  if (run.outDir) for (const entry of list(run.outDir)) last = Math.max(last, mtime(join(run.outDir, entry.name)))
  if (run.cwd) {
    try {
      const out = execFileSync('git', ['-C', run.cwd, 'status', '--porcelain=v1', '-z', '--untracked-files=normal'], {
        encoding: 'utf8',
        timeout: 5_000,
        maxBuffer: 8 << 20,
        // Never take the index lock the implementer's own git calls need.
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
        windowsHide: true,
      })
      for (const entry of out.split('\0').slice(0, 300)) {
        if (entry.length > 3) last = Math.max(last, mtime(join(run.cwd, entry.slice(3))))
      }
    } catch {
      // Not a repository, or git is busy: the out-dir alone speaks.
    }
  }
  return last
}

async function safe(id, name, read) {
  try {
    return await read()
  } catch (error) {
    return { id, name, windows: [], note: `read failed: ${String(error?.message ?? error).slice(0, 80)}` }
  }
}

// Alerts for what the whole machine shares (a relay that ended or stalled,
// a limit past WARN_PERCENT or on course to run out) are decided here, so
// that with several sessions open each one is sent once: the session whose
// collector first creates the claim file (an exclusive create, atomic across
// processes) sends it.
const WARN_PERCENT = 90
const STALL_MS = 20 * 60_000
const CLAIMS = join(CACHE, 'claims')
const RUNS_SEEN = join(CACHE, 'runs-seen.json')
const FINISHED = join(CACHE, 'finished.json')
const DAY = 24 * HOUR

function span(ms) {
  const minutes = Math.max(0, Math.round(ms / 60_000))
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h${String(minutes % 60).padStart(2, '0')}m`
  return `${Math.floor(hours / 24)}d${hours % 24}h`
}

function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return fallback
  }
}

function writeJson(path, value) {
  mkdirSync(CACHE, { recursive: true, mode: 0o700 })
  const draft = `${path}.${process.pid}`
  writeFileSync(draft, JSON.stringify(value), { mode: 0o600 })
  try {
    renameSync(draft, path)
  } catch {
    // Windows refuses to replace a file another process has open: write in place.
    writeFileSync(path, JSON.stringify(value), { mode: 0o600 })
    rmSync(draft, { force: true })
  }
}

function claim(key) {
  mkdirSync(CLAIMS, { recursive: true })
  try {
    closeSync(openSync(join(CLAIMS, key.replace(/[^\w.-]/g, '_')), 'wx'))
    return true
  } catch {
    return false
  }
}

function pruneClaims() {
  for (const dir of [CLAIMS, join(CACHE, 'deliveries')]) {
    for (const entry of list(dir)) {
      const path = join(dir, entry.name)
      // Keep in-flight leases until delivery.mjs expires them after 2m.
      if (NOW - mtime(path) > 8 * DAY) rmSync(path, { force: true })
    }
  }
}

const runKey = run => `${run.pid}-${run.agent}-${run.brief}`

function summarize(run) {
  const result = run.outDir ? readJson(join(run.outDir, 'result.json'), {}) : {}
  if (run.agent === 'grok' && typeof result.status === 'string') {
    // The default relay folder is scanned too; this covers a custom --out-dir.
    writeJson(join(CACHE, 'grok-limit.json'), {
      at: Date.parse(result.finishedAt) || NOW,
      isLimit: result.status !== 'completed' && GROK_LIMIT.test(String(result.stderrTail ?? '')),
    })
  }
  return {
    agent: run.agent,
    repo: run.repo,
    brief: run.brief,
    status: typeof result.status === 'string' ? result.status : 'ended',
    files: Array.isArray(result.touchedFiles) ? result.touchedFiles.length : undefined,
    startedAt: run.startedAt,
    endedAt: NOW,
  }
}

// Runs another session saw that are gone now, each claimed by one session.
function endedRuns(running) {
  const seen = readJson(RUNS_SEEN, undefined)
  writeJson(RUNS_SEEN, { at: NOW, runs: running })
  // A list no session wrote for 3 minutes is too old to time an end by.
  if (seen === undefined || NOW - seen.at > 3 * 60_000) return []
  const live = new Set(running.map(runKey))
  const ended = seen.runs.filter(run => !live.has(runKey(run)) && claim(`ended-${runKey(run)}`)).map(summarize)
  if (ended.length > 0) writeJson(FINISHED, [...ended, ...readJson(FINISHED, [])].slice(0, 10))
  return ended
}

// When a window reaches 100% at the average pace since it opened (idle
// hours included), kept only where that is before it resets. The pace of the
// last hour or two overstates a week: it assumes the burst never stops.
// A window under a fifth gone has too little history to judge. Only fixed
// windows carry `windowMs`: Antigravity's buckets refill as they go, their
// reset time moving with use, so they get no forecast.

function forecasts(rows) {
  const found = {}
  for (const row of rows) {
    for (const window of row.windows) {
      const windowMs = window.windowMs
      if (window.resetsAt === undefined || windowMs === undefined) continue
      const elapsed = NOW - (window.resetsAt - windowMs)
      if (elapsed < windowMs / 5 || window.percentUsed <= 0 || window.percentUsed >= 100) continue
      const outAt = Math.round(NOW + ((100 - window.percentUsed) * elapsed) / window.percentUsed)
      if (outAt < window.resetsAt) found[`${row.id}|${window.label}`] = outAt
    }
  }
  return found
}

// One warn alert per crossing of WARN_PERCENT: the window must fall 10 points
// under it (a reset, or real relief) before it can warn again. A window's own
// reset time is not part of the key, because Antigravity's moves with use and
// would send the same warning every poll. A forecast is sent once per window
// instance, and not at all once the window is past WARN_PERCENT, where the
// warn alert already said more. The claim file keeps two sessions that read
// the state at the same time from both sending.
const LIMIT_STATE = join(CACHE, 'limit-alerts.json')

function limitAlerts(rows, outAts) {
  const alerts = []
  const state = readJson(LIMIT_STATE, {})
  for (const row of rows) {
    for (const window of row.windows) {
      const key = `${row.id}|${window.label}`
      const mine = (state[key] ??= { episode: 0, warned: false })
      const reset = window.resetsAt === undefined ? '' : `, resets in ${span(window.resetsAt - NOW)}`
      if (window.percentUsed >= WARN_PERCENT) {
        mine.warned = true
        // Offered on every poll while the window stays past WARN_PERCENT; the
        // id holds for the whole episode, so delivery sends it once.
        alerts.push({
          id: eventId(`warn:${row.id}:${window.label}:${mine.episode}`),
          kind: 'limit', title: 'Usage limit close',
          body: `${row.name} ${window.label} limit at ${Math.round(window.percentUsed)}%${reset}`,
        })
      } else if (window.percentUsed < WARN_PERCENT - 10 && mine.warned) {
        mine.warned = false
        mine.episode += 1
      }
      const outAt = outAts[key]
      const instance = window.resetsAt === undefined ? undefined : Math.floor(window.resetsAt / HOUR)
      if (outAt !== undefined && instance !== undefined && window.percentUsed >= 50 && window.percentUsed < WARN_PERCENT) {
        alerts.push({
          id: eventId(`forecast:${row.id}:${window.label}:${instance}`),
          kind: 'limit', title: 'Usage limit forecast',
          body: `${row.name} ${window.label} runs out in ~${span(outAt - NOW)} at this pace${reset}`,
        })
      }
    }
  }
  writeJson(LIMIT_STATE, state)
  return alerts
}

// Claude's plan, from the sign-in the CLI reports; the rate-limit tier in
// ~/.claude.json tells Max 5x from Max 20x. Cached for an hour.
function claudePlan() {
  const cachePath = join(CACHE, 'claude-plan.json')
  if (NOW - mtime(cachePath) < HOUR) return readJson(cachePath, {}).plan
  let plan
  try {
    const status = JSON.parse(execFileSync('claude', ['auth', 'status'], { encoding: 'utf8', timeout: 10_000, windowsHide: true }))
    const type = status.subscriptionType ?? status.planTier
    if (typeof type === 'string' && type !== '') {
      const account = readJson(join(HOME, '.claude.json'), {}).oauthAccount ?? {}
      const tier = `${account.userRateLimitTier ?? ''} ${account.organizationRateLimitTier ?? ''}`.match(/max_(\d+x)/)?.[1]
      plan = `${type.charAt(0).toUpperCase()}${type.slice(1)}${tier ? ` ${tier}` : ''}`
    }
  } catch {
    // No claude on PATH, or signed in by API key: no plan to show.
  }
  mkdirSync(CACHE, { recursive: true })
  writeFileSync(cachePath, JSON.stringify({ plan }))
  return plan
}

// The session passes Claude's own windows, which only it can read.
function claudeWindows() {
  const at = process.argv.indexOf('--claude')
  try {
    if (at >= 0) {
      const windows = JSON.parse(process.argv[at + 1] ?? '[]')
      try { writeJson(join(CACHE, 'claude-usage.json'), { at: NOW, windows }) } catch { /* cache is optional */ }
      return windows
    }
    const saved = readJson(join(CACHE, 'claude-usage.json'), {})
    return NOW - saved.at < 10 * 60_000 && Array.isArray(saved.windows)
      ? saved.windows.filter(window => window.resetsAt === undefined || window.resetsAt > NOW) : []
  } catch {
    return []
  }
}

let running = []
let error
try {
  running = runs()
} catch (failure) {
  error = `process list failed: ${String(failure?.message ?? failure).slice(0, 80)}`
}
for (const run of running) run.progressAt = progressAt(run)
const delegates = findDelegates()
const disabled = new Set(readJson(CONFIG, {}).disabledAgents ?? [])
const readers = {
  codex: () => safe('codex', 'Codex', () => codex(running)),
  agy: () => safe('agy', 'Antigravity', () => antigravity(running)),
  grok: () => safe('grok', 'Grok', () => grok(running)),
}
// Only an agent that has a delegate skill, has its CLI installed and is not
// switched off in the pane is read: a switched-off agent costs no call.
const agents = []
for (const one of delegates) {
  if (readers[one.id] !== undefined && one.hasCli && !disabled.has(one.id)) agents.push(await readers[one.id]())
}

const alerts = []
let outAts = {}
const claude = { id: 'claude', name: 'Claude', windows: claudeWindows() }
try {
  pruneClaims()
  if (error === undefined) endedRuns(running)
  // Re-offer recent completions instead of claiming a notification before
  // sending it. Per-channel receipts suppress repeat delivery.
  for (const done of readJson(FINISHED, []).filter(one => NOW - one.endedAt < HOUR).slice(0, 10)) {
    // A completed run under a minute was watched start to end: no alert for it.
    if (done.status === 'completed' && done.endedAt - done.startedAt < 60_000) continue
    const files = done.files === undefined ? '' : ` · ${done.files} file${done.files === 1 ? '' : 's'}`
    alerts.push({
      id: eventId(`ended:${done.agent}:${done.repo}:${done.brief}:${done.startedAt}`),
      kind: 'relay',
      title: `${done.agent} ${done.status}`,
      body: `${done.repo} · ${done.brief}${files} · ${span(done.endedAt - done.startedAt)}`,
    })
  }
  for (const run of running) {
    const idleMs = NOW - run.progressAt
    // One alert per relay: the id leaves out the progress time, which moves.
    if (NOW - run.startedAt >= STALL_MS && idleMs >= STALL_MS) {
      alerts.push({
        id: eventId(`stuck:${runKey(run)}:${run.startedAt}`),
        kind: 'relay', title: `${run.agent} may be stuck`,
        body: `${run.repo} · ${run.brief}: no file change for ${span(idleMs)}`,
      })
    }
  }
  const rows = [claude, ...agents]
  outAts = forecasts(rows)
  alerts.push(...limitAlerts(rows, outAts))
} catch (failure) {
  error = `alerts failed: ${String(failure?.message ?? failure).slice(0, 80)}`
}
const finished = readJson(FINISHED, []).filter(done => NOW - done.endedAt < HOUR).slice(0, 3)
let claudePlanName
try {
  claudePlanName = claudePlan()
} catch {
  // The pane draws Claude without a plan.
}
const snapshot = {
  at: NOW,
  claude: { ...claude, plan: claudePlanName },
  agents,
  delegates,
  disabled: [...disabled],
  runs: running,
  finished,
  forecasts: outAts,
  alerts,
  error,
  claudePlan: claudePlanName,
}
try { writeJson(join(CACHE, 'snapshot.json'), snapshot) } catch { /* a read-only cache must not hide the reading */ }
process.stdout.write(JSON.stringify(snapshot))
