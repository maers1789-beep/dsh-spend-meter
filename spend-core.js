/**
 * DeepSeek + Polza spend core.
 *
 * Scans DSH session logs (concatenated-zstd JSONL frames) and prices the token
 * usage of every model call:
 *
 * - DeepSeek routes (`deepseek-account`, `deepseek-official`) with the official
 *   China-platform price list in CNY (peak/off-peak by Beijing time);
 * - Polza routes (`polza`): the actual RUB charges of the API key from
 *   Polza's generation history (`GET /v1/history/generations`). The catalog
 *   estimate remains the fallback when the history is unavailable.
 *
 * Every route is reported separately — per service (DeepSeek / Польза) and per
 * model — both in RUB and in CNY at the CBR daily rate. The module imports only
 * node built-ins so it can run inside the Harness Host and standalone.
 *
 * @module dsh-spend-meter/core
 */

import { mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

/** Zstandard frame magic number (little endian). */
const ZSTD_MAGIC = 0xFD2FB528

/** Beijing time (UTC+8) governs DeepSeek peak hours. */
const PEKING_OFFSET_MINUTES = 480

/**
 * Polza's accounting periods start at 01:00 Moscow time (UTC+3), i.e. at
 * 22:00 UTC of the previous day. Adding 120 minutes to an instant makes its
 * UTC date equal to its Polza accounting date.
 */
const POLZA_OFFSET_MINUTES = 120

/** Default accounting-day offset: 120 = Polza day starts at 01:00 MSK. */
const DEFAULT_ACCOUNTING_OFFSET_MINUTES = POLZA_OFFSET_MINUTES

/** Polza API base URL and paths used for the actual spend ledger. */
export const POLZA_DEFAULT_API_BASE = 'https://polza.ai/api'
const POLZA_HISTORY_PATH = '/v1/history/generations'
const POLZA_HISTORY_PAGE_LIMIT = 100
const DEFAULT_POLZA_HISTORY_DAYS = 31
const DEFAULT_POLZA_HISTORY_MAX_PAGES = 80
const DEFAULT_POLZA_REQUEST_TIMEOUT_MS = 20000

/** Beijing-time weekdays (0 = Sunday) on which DeepSeek peak pricing applies. */
const PEAK_WEEKDAYS = new Set([1, 2, 3, 4, 5])

/** Peak windows as minutes since Beijing midnight: 09:00-12:00 and 14:00-18:00. */
const PEAK_WINDOWS = Object.freeze([
  Object.freeze({ from: 9 * 60, to: 12 * 60 }),
  Object.freeze({ from: 14 * 60, to: 18 * 60 }),
])

/** Default providers whose inference is billed by DeepSeek in CNY. */
export const DEFAULT_PROVIDERS = Object.freeze(['deepseek-account', 'deepseek-official'])

/** Default providers whose inference is billed by Polza in RUB. */
export const DEFAULT_POLZA_PROVIDERS = Object.freeze(['polza'])

/** Human labels of the services the snapshot splits spend into. */
export const SERVICE_LABELS = Object.freeze({ deepseek: 'DeepSeek', polza: 'Польза' })

/** Fixed order of services in the snapshot. */
const SERVICE_ORDER = Object.freeze(['deepseek', 'polza'])

/**
 * Official China-platform prices in CNY per 1M tokens.
 * Source: https://api-docs.deepseek.com/zh-cn/quick_start/pricing
 * Peak: Beijing time Mon-Fri 09:00-12:00 and 14:00-18:00; all other hours are
 * off-peak at half price. Chinese public holidays are not modelled.
 */
export const DEFAULT_PRICES = Object.freeze({
  'deepseek-flash': Object.freeze({
    hitOff: 0.02, hitPeak: 0.04,
    missOff: 1, missPeak: 2,
    outOff: 4, outPeak: 8,
  }),
  'deepseek-v4-pro': Object.freeze({
    hitOff: 0.15, hitPeak: 0.3,
    missOff: 4.5, missPeak: 9,
    outOff: 13.5, outPeak: 27,
  }),
})

/** CBR XML id of the Chinese yuan. */
const CBR_CNY_ID = 'R01375'
const CBR_URL = 'https://www.cbr.ru/scripts/XML_daily.asp'

/**
 * Locate the structurally complete Zstandard frames of a concatenated stream.
 * The session backend appends one frame per batch, so a whole-file
 * decompression stops after the first frame.
 * @param {Buffer} buffer - bytes currently present in the session artifact.
 * @returns {{ frames: Array<{ start: number, end: number }>, tornStart?: number }}
 */
export function scanZstdFrames (buffer) {
  const frames = []
  let offset = 0
  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4) return { frames, tornStart: start }
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) {
      throw new Error(`invalid zstd frame magic at byte ${offset}`)
    }
    offset += 4
    if (offset >= buffer.length) return { frames, tornStart: start }
    const descriptor = buffer.readUInt8(offset)
    offset += 1
    if ((descriptor & 0x18) !== 0) {
      throw new Error(`reserved zstd frame-header bit at byte ${offset - 1}`)
    }
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 0x20) !== 0
    const checksum = (descriptor & 0x04) !== 0
    const dictionaryFlag = descriptor & 0x03
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0
      ? (singleSegment ? 1 : 0)
      : 1 << contentSizeFlag
    offset += (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start }
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 0x03
      const blockSize = blockHeader >>> 3
      if (blockType === 0x03) throw new Error(`reserved zstd block type at byte ${offset - 3}`)
      const payloadBytes = blockType === 0x01 ? 1 : blockSize
      if (buffer.length - offset < payloadBytes) return { frames, tornStart: start }
      offset += payloadBytes
      if (lastBlock) break
    }
    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start }
      offset += 4
    }
    frames.push({ start, end: offset })
  }
  return { frames }
}

/**
 * Read one session artifact as UTF-8 JSONL text, tolerating a torn tail.
 * @param {Buffer} buffer - session artifact bytes.
 * @returns {string}
 */
export function decodeSessionArtifact (buffer) {
  const { frames } = scanZstdFrames(buffer)
  let text = ''
  for (const frame of frames) {
    text += zstdDecompressSync(buffer.subarray(frame.start, frame.end)).toString('utf8')
  }
  return text
}

/**
 * Whether one instant falls into a DeepSeek peak window (Beijing time, Mon-Fri
 * 09:00-12:00 and 14:00-18:00).
 * @param {number} time - epoch milliseconds.
 * @returns {boolean}
 */
export function isPeak (time) {
  const beijing = new Date(time + PEKING_OFFSET_MINUTES * 60_000)
  if (!PEAK_WEEKDAYS.has(beijing.getUTCDay())) return false
  const minute = beijing.getUTCHours() * 60 + beijing.getUTCMinutes()
  return PEAK_WINDOWS.some((window) => minute >= window.from && minute < window.to)
}

/**
 * The first instant after `time` when the DeepSeek tariff flips between peak
 * and off-peak. Peak boundaries fall on whole minutes of Beijing time.
 * @param {number} time - epoch milliseconds.
 * @returns {number} epoch milliseconds of the next boundary.
 */
export function nextTariffChange (time) {
  const current = isPeak(time)
  const start = Math.floor(time / 60_000) * 60_000
  for (let minute = 1; minute <= 7 * 24 * 60; minute += 1) {
    const candidate = start + minute * 60_000
    if (isPeak(candidate) !== current) return candidate
  }
  return start + 7 * 24 * 60 * 60_000
}

/** Format minutes since midnight as `HH:MM`. */
function hhmm (minutes) {
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`
}

/**
 * Accounting day key of one instant.
 *
 * The default offset is 120 minutes, so the day flips at 22:00 UTC =
 * 01:00 Moscow time, matching Polza's daily/weekly/monthly counters. Pass
 * 180 for ordinary Moscow calendar days (midnight boundary).
 * @param {number} time - epoch milliseconds.
 * @param {number} offsetMinutes - minutes added to UTC before taking the date.
 * @returns {string} `YYYY-MM-DD`.
 */
export function dayKey (time, offsetMinutes = DEFAULT_ACCOUNTING_OFFSET_MINUTES) {
  return new Date(time + offsetMinutes * 60_000).toISOString().slice(0, 10)
}

/**
 * Epoch milliseconds of the start of an accounting day key.
 * @param {string} key - `YYYY-MM-DD` produced by {@link dayKey}.
 * @param {number} offsetMinutes - the same offset that produced the key.
 * @returns {number}
 */
export function dayKeyStart (key, offsetMinutes = DEFAULT_ACCOUNTING_OFFSET_MINUTES) {
  return Date.parse(`${key}T00:00:00.000Z`) - offsetMinutes * 60_000
}

/**
 * Day keys of the current accounting day, week (from Monday) and month
 * (from the 1st), plus the trailing 31-day list for the daily series.
 * @param {number} now - epoch milliseconds.
 * @param {number} offsetMinutes - minutes added to UTC before taking the date.
 * @returns {{ today: string[], week: string[], month: string[], byDay: string[] }}
 */
export function accountingPeriodKeys (now, offsetMinutes = DEFAULT_ACCOUNTING_OFFSET_MINUTES) {
  const dayMs = 86_400_000
  const shifted = new Date(now + offsetMinutes * 60_000)
  const todayKey = shifted.toISOString().slice(0, 10)
  const weekday = shifted.getUTCDay()
  const sinceMonday = (weekday + 6) % 7
  const dayOfMonth = shifted.getUTCDate()
  const week = Array.from({ length: sinceMonday + 1 }, (_, index) => dayKey(now - (sinceMonday - index) * dayMs, offsetMinutes))
  const month = Array.from({ length: dayOfMonth }, (_, index) => dayKey(now - (dayOfMonth - 1 - index) * dayMs, offsetMinutes))
  const byDay = Array.from({ length: 31 }, (_, index) => dayKey(now - index * dayMs, offsetMinutes))
  return { today: [todayKey], week, month, byDay }
}

/** Create an empty usage bucket `[hitPeak, missPeak, outPeak, hitOff, missOff, outOff, calls, cacheWrite]`. */
function emptyBucket () {
  return [0, 0, 0, 0, 0, 0, 0, 0]
}

/** Merge one bucket into another in place. */
function addBucket (target, source) {
  for (let i = 0; i < 8; i += 1) target[i] += source[i]
}

/**
 * Parse one session log into per-day, per-route token buckets. Pricing is not
 * applied here: the same parse serves every price list, so a catalog refresh
 * does not force a full rescan of the session artifacts.
 *
 * Route keys are `provider\0model`; buckets are
 * `[hitPeak, missPeak, outPeak, hitOff, missOff, outOff, calls, cacheWrite]`
 * (peak slots are only meaningful for DeepSeek; `miss` includes `cacheWrite`,
 * and the last slot keeps the cache-write part for the Polza price list, which
 * bills cache writes separately).
 *
 * @param {string} text - JSONL text.
 * @param {{ utcOffsetMinutes?: number }} [options] - accounting-day offset.
 * @returns {{ days: Map<string, Map<string, number[]>> }}
 */
export function parseSessionText (text, options = {}) {
  const utcOffsetMinutes = options.utcOffsetMinutes ?? DEFAULT_ACCOUNTING_OFFSET_MINUTES
  const days = new Map()
  for (const line of text.split('\n')) {
    if (line.length < 40) continue
    let event
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    if (event === null || typeof event !== 'object' || event.type !== 'assistant/message') continue
    const data = event.data
    if (data === null || typeof data !== 'object' || data.usage === undefined) continue
    const message = data.message
    const source = message !== undefined && message !== null ? message.source : undefined
    if (source === undefined || source === null || source.kind !== 'model') continue
    const provider = typeof source.provider === 'string' ? source.provider : ''
    const model = typeof source.model === 'string' ? source.model : ''
    if (provider === '' || model === '') continue
    const usage = data.usage
    const time = typeof event.time === 'number' ? event.time : Date.now()
    const key = dayKey(time, utcOffsetMinutes)
    let routes = days.get(key)
    if (routes === undefined) {
      routes = new Map()
      days.set(key, routes)
    }
    const route = `${provider}\u0000${model}`
    let bucket = routes.get(route)
    if (bucket === undefined) {
      bucket = emptyBucket()
      routes.set(route, bucket)
    }
    const hit = Number(usage.cacheReadTokens) || 0
    const cacheWrite = Number(usage.cacheWriteTokens) || 0
    const miss = (Number(usage.inputTokens) || 0) + cacheWrite
    const out = Number(usage.outputTokens) || 0
    const peak = isPeak(time)
    bucket[peak ? 0 : 3] += hit
    bucket[peak ? 1 : 4] += miss
    bucket[peak ? 2 : 5] += out
    bucket[6] += 1
    bucket[7] += cacheWrite
  }
  return { days }
}

/**
 * Price one DeepSeek bucket in CNY.
 * @param {number[]} bucket - usage bucket.
 * @param {object} price - per-1M prices of the model.
 * @returns {number}
 */
export function bucketCny (bucket, price) {
  return (
    bucket[0] * price.hitPeak +
    bucket[1] * price.missPeak +
    bucket[2] * price.outPeak +
    bucket[3] * price.hitOff +
    bucket[4] * price.missOff +
    bucket[5] * price.outOff
  ) / 1_000_000
}

/**
 * Convert one DeepSeek bucket into a display-independent total.
 * @param {number[]} bucket - usage bucket.
 * @param {object} price - per-1M prices of the model.
 * @param {number} rate - CNY to RUB rate.
 * @returns {{ cny: number, rub: number, calls: number, hit: number, miss: number, out: number }}
 */
export function bucketTotal (bucket, price, rate) {
  const cny = bucketCny(bucket, price)
  return {
    cny,
    rub: cny * rate,
    calls: bucket[6],
    hit: bucket[0] + bucket[3],
    miss: bucket[1] + bucket[4],
    out: bucket[2] + bucket[5],
  }
}

/** Plain `[hit, miss, out, calls]` view of one bucket. */
function bucketTokens (bucket) {
  return {
    hit: bucket[0] + bucket[3],
    miss: bucket[1] + bucket[4],
    out: bucket[2] + bucket[5],
    calls: bucket[6],
    cacheWrite: bucket[7],
  }
}

/** Price one bucket through a resolved route price: `{ kind, price }`. */
function routeCost (bucket, resolved, rate) {
  if (resolved.kind === 'deepseek') {
    const cny = bucketCny(bucket, resolved.price)
    return { cny, rub: cny * rate }
  }
  const price = resolved.price
  const tokens = bucketTokens(bucket)
  const cacheWrite = Math.min(tokens.cacheWrite, tokens.miss)
  const promptOnly = tokens.miss - cacheWrite
  const rub = (
    tokens.hit * price.cacheRead +
    promptOnly * price.prompt +
    cacheWrite * price.cacheWrite +
    tokens.out * price.completion
  ) / 1_000_000
  return { cny: rate > 0 ? rub / rate : 0, rub }
}

/** Round a number to a fixed number of decimals. */
function round (value, digits = 6) {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

/** List session artifact paths under the sessions root. */
async function listSessionFiles (sessionsRoot) {
  const files = []
  async function walk (directory) {
    let entries
    try {
      entries = await readdir(directory, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) {
        await walk(path)
      } else if (/\.jsonl(\.zstd)?$/.test(entry.name)) {
        files.push(path)
      }
    }
  }
  await walk(sessionsRoot)
  return files
}

/**
 * Fetch the CBR daily CNY/RUB rate.
 * @param {number} timeoutMs - request deadline.
 * @returns {Promise<{ value: number, date: string, source: 'cbr' }>}
 */
export async function fetchCnyRub (timeoutMs = 8000) {
  const response = await fetch(CBR_URL, { signal: AbortSignal.timeout(timeoutMs) })
  if (!response.ok) throw new Error(`CBR HTTP ${response.status}`)
  const text = await response.text()
  const block = new RegExp(`<Valute ID="${CBR_CNY_ID}">([\\s\\S]*?)</Valute>`).exec(text)
  if (block === null) throw new Error('CBR yuan entry not found')
  const nominal = Number(/<Nominal>([\d.]+)<\/Nominal>/.exec(block[1])?.[1])
  const value = Number(/<Value>([\d.,]+)<\/Value>/.exec(block[1])?.[1]?.replace(',', '.'))
  const date = /<Date>([^<]+)<\/Date>/.exec(text)?.[1] ?? ''
  if (!(nominal > 0) || !(value > 0)) throw new Error('CBR yuan rate is malformed')
  return { value: value / nominal, date, source: 'cbr' }
}

/**
 * Read the Polza catalog and turn it into a per-1M-token RUB price map.
 * The catalog is written by the Polza plugin; a missing file leaves the Polza
 * routes unpriced instead of failing the refresh.
 *
 * @param {string} path - catalog.json path.
 * @returns {Promise<{ prices: Record<string, { prompt: number, completion: number, cacheRead: number, cacheWrite: number }>, names: Record<string, string>, fetchedAt: string|null, models: number }>}
 */
export async function readPolzaCatalog (path) {
  const raw = JSON.parse(await readFile(path, 'utf8'))
  const list = Array.isArray(raw) ? raw : (raw !== null && typeof raw === 'object' && Array.isArray(raw.models) ? raw.models : [])
  const prices = {}
  const names = {}
  for (const model of list) {
    if (model === null || typeof model !== 'object') continue
    const id = model.id
    const pricing = model.pricing
    if (typeof id !== 'string' || id === '' || pricing === null || typeof pricing !== 'object') continue
    const prompt = Number(pricing.promptPerMillion)
    const completion = Number(pricing.completionPerMillion)
    if (!(prompt > 0) || !(completion > 0)) continue
    const cacheRead = Number(pricing.cacheReadPerMillion)
    const cacheWrite = Number(pricing.cacheWritePerMillion)
    prices[id] = {
      prompt,
      completion,
      cacheRead: cacheRead > 0 ? cacheRead : prompt,
      cacheWrite: cacheWrite > 0 ? cacheWrite : prompt,
    }
    if (typeof model.name === 'string' && model.name !== '') names[id] = model.name
  }
  return {
    prices,
    names,
    fetchedAt: typeof raw?.fetchedAt === 'string' ? raw.fetchedAt : null,
    models: list.length,
  }
}

/** Finite number or 0 for an untrusted API value. */
function toNumber (value) {
  const number = Number(value)
  return Number.isFinite(number) ? number : 0
}

/**
 * Reduce one Polza generation record (API or cache shape) to the fields the
 * meter needs. Returns undefined for a malformed record.
 * @param {any} raw - history item or a record previously normalized.
 * @returns {{ id: string, createdAt: number, model: string, label: string, provider: string, cost: number, status: string, requestType: string, tokens: { hit: number, miss: number, out: number } } | undefined}
 */
export function normalizePolzaHistoryItem (raw) {
  if (raw === null || typeof raw !== 'object') return undefined
  const id = typeof raw.id === 'string' ? raw.id : ''
  const createdAt = typeof raw.createdAt === 'number' ? raw.createdAt : Date.parse(raw.createdAt)
  if (id === '' || !Number.isFinite(createdAt)) return undefined
  const model = typeof raw.model === 'string' && raw.model !== '' ? raw.model : 'unknown'
  const label = typeof raw.modelDisplayName === 'string' && raw.modelDisplayName !== ''
    ? raw.modelDisplayName
    : (typeof raw.label === 'string' && raw.label !== '' ? raw.label : model)
  let hit = 0
  let miss = 0
  let out = 0
  if (raw.usage !== null && typeof raw.usage === 'object') {
    const prompt = toNumber(raw.usage.prompt_tokens)
    hit = Math.max(0, toNumber(raw.usage.prompt_tokens_details?.cached_tokens))
    hit = Math.min(hit, prompt)
    miss = Math.max(0, prompt - hit)
    out = Math.max(0, toNumber(raw.usage.completion_tokens))
  } else if (raw.tokens !== null && typeof raw.tokens === 'object') {
    hit = Math.max(0, toNumber(raw.tokens.hit))
    miss = Math.max(0, toNumber(raw.tokens.miss))
    out = Math.max(0, toNumber(raw.tokens.out))
  }
  return {
    id,
    createdAt,
    model,
    label,
    provider: typeof raw.provider === 'string' ? raw.provider : '',
    cost: toNumber(raw.cost ?? raw.clientCost),
    status: typeof raw.status === 'string' ? raw.status : 'completed',
    requestType: typeof raw.requestType === 'string' ? raw.requestType : 'chat',
    tokens: { hit, miss, out },
  }
}

/**
 * Actual Polza spend from the generation history for the given accounting-day
 * keys (the history's own day boundary: 01:00 Moscow time).
 * @param {Iterable<any>} items - raw or normalized history records.
 * @param {string[]} keys - day keys to include.
 * @param {number} rate - CNY/RUB rate for the equivalent yuan amount.
 * @param {Record<string, string>} [names] - catalog display names by model id.
 * @returns {{ id: string, label: string, rub: number, cny: number, calls: number, tokens: { hit: number, miss: number, out: number }, models: Array<object> }}
 */
export function summarizePolzaHistory (items, keys, rate = 0, names = {}) {
  const included = new Set(keys)
  const models = new Map()
  let rub = 0
  let calls = 0
  let hit = 0
  let miss = 0
  let out = 0
  for (const raw of items) {
    const item = normalizePolzaHistoryItem(raw)
    if (item === undefined) continue
    if (!included.has(dayKey(item.createdAt, POLZA_OFFSET_MINUTES))) continue
    rub += item.cost
    calls += 1
    hit += item.tokens.hit
    miss += item.tokens.miss
    out += item.tokens.out
    let model = models.get(item.model)
    if (model === undefined) {
      const label = item.label !== '' && item.label !== item.model
        ? item.label
        : (typeof names[item.model] === 'string' && names[item.model] !== '' ? names[item.model] : item.model)
      model = { provider: 'polza', model: item.model, label, rub: 0, calls: 0, hit: 0, miss: 0, out: 0 }
      models.set(item.model, model)
    }
    model.rub += item.cost
    model.calls += 1
    model.hit += item.tokens.hit
    model.miss += item.tokens.miss
    model.out += item.tokens.out
  }
  return {
    id: 'polza',
    label: SERVICE_LABELS.polza,
    rub: round(rub, 4),
    cny: round(rate > 0 ? rub / rate : 0, 6),
    calls,
    tokens: { hit, miss, out },
    models: [...models.values()]
      .map((model) => ({
        provider: 'polza',
        model: model.model,
        label: model.label,
        rub: round(model.rub, 6),
        cny: round(rate > 0 ? model.rub / rate : 0, 6),
        calls: model.calls,
        tokens: { hit: model.hit, miss: model.miss, out: model.out },
      }))
      .sort((left, right) => right.rub - left.rub),
  }
}

/**
 * Fetch one page of Polza generation history (newest first).
 * @param {{ baseUrl?: string, apiKey: string, dateFrom: number | string, page?: number, limit?: number, timeoutMs?: number }} options
 * @returns {Promise<{ items: any[], total: number, totalPages: number }>}
 */
export async function fetchPolzaHistoryPage (options) {
  const baseUrl = String(options.baseUrl ?? POLZA_DEFAULT_API_BASE).replace(/\/+$/u, '')
  const url = new URL(`${baseUrl}${POLZA_HISTORY_PATH}`)
  url.searchParams.set('page', String(options.page ?? 1))
  url.searchParams.set('limit', String(options.limit ?? POLZA_HISTORY_PAGE_LIMIT))
  url.searchParams.set('sortBy', 'createdAt')
  url.searchParams.set('sortOrder', 'desc')
  url.searchParams.set('dateFrom', new Date(options.dateFrom).toISOString())
  const response = await fetch(url, {
    headers: {
      authorization: `Bearer ${String(options.apiKey).trim()}`,
      accept: 'application/json',
    },
    signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_POLZA_REQUEST_TIMEOUT_MS),
  })
  if (!response.ok) throw new Error(`Polza history HTTP ${response.status}`)
  const body = await response.json()
  const items = Array.isArray(body?.items) ? body.items : []
  const total = toNumber(body?.meta?.total)
  const totalPages = Math.max(1, Math.trunc(toNumber(body?.meta?.totalPages)) || Math.ceil(total / POLZA_HISTORY_PAGE_LIMIT) || 1)
  return { items, total, totalPages }
}

/**
 * Create the incremental session scanner and snapshot builder.
 * @param {object} [options] - pricing and refresh options.
 */
export function createSpendMeter (options = {}) {
  const dshHome = options.dshHome ?? process.env.DSH_HOME ?? join(homedir(), '.dsh')
  const sessionsRoot = join(dshHome, 'sessions')
  const primarySummaryPath = join(dshHome, 'spend', 'summary.json')
  const summaryPaths = options.summaryPaths ?? [primarySummaryPath]
  const providers = options.providers ?? DEFAULT_PROVIDERS
  const polzaProviders = options.polzaProviders ?? DEFAULT_POLZA_PROVIDERS
  const providerSet = new Set(providers)
  const polzaProviderSet = new Set(polzaProviders)
  const prices = options.prices ?? DEFAULT_PRICES
  const polzaCatalogPath = options.polzaCatalogPath ?? join(dshHome, 'polza', 'catalog.json')
  const polzaPriceOverrides = options.polzaPrices ?? {}
  const utcOffsetMinutes = options.utcOffsetMinutes ?? DEFAULT_ACCOUNTING_OFFSET_MINUTES
  const fixedCnyRub = options.fixedCnyRub
  const writeSummaryFile = options.writeSummaryFile !== false
  const polzaUsageEnabled = options.polzaUsage !== false
  const polzaApiBase = String(options.polzaBaseUrl ?? POLZA_DEFAULT_API_BASE)
  const polzaHistoryDays = Math.max(1, Math.trunc(Number(options.polzaHistoryDays) || DEFAULT_POLZA_HISTORY_DAYS))
  const polzaHistoryMaxPages = Math.max(1, Math.trunc(Number(options.polzaHistoryMaxPages) || DEFAULT_POLZA_HISTORY_MAX_PAGES))
  const polzaRequestTimeoutMs = Math.max(1000, Number(options.polzaRequestTimeoutMs) || DEFAULT_POLZA_REQUEST_TIMEOUT_MS)
  const polzaHistoryCachePath = options.polzaHistoryCachePath ?? join(dshHome, 'spend', 'polza-history-cache.json')
  const polzaApiKeyEnv = typeof options.polzaApiKeyEnv === 'string' && options.polzaApiKeyEnv.trim() !== ''
    ? options.polzaApiKeyEnv.trim()
    : 'POLZA_API_KEY'
  async function resolvePolzaKey () {
    if (typeof options.polzaApiKey === 'string' && options.polzaApiKey.trim() !== '') return options.polzaApiKey.trim()
    if (typeof options.resolvePolzaApiKey === 'function') {
      const resolved = await options.resolvePolzaApiKey()
      if (typeof resolved === 'string' && resolved.trim() !== '') return resolved.trim()
    }
    const ambient = process.env[polzaApiKeyEnv]
    return typeof ambient === 'string' && ambient.trim() !== '' ? ambient.trim() : undefined
  }
  /** Current DeepSeek tariff, its schedule and the price list, for the UI. */
  function buildTariff (time) {
    const peak = isPeak(time)
    return {
      currency: 'CNY',
      unit: '1M tokens',
      timezone: 'UTC+08:00',
      active: peak ? 'peak' : 'off',
      nextChange: nextTariffChange(time),
      offPeakFactor: 0.5,
      schedule: PEAK_WINDOWS.map((window) => ({
        weekdays: [1, 2, 3, 4, 5],
        from: hhmm(window.from),
        to: hhmm(window.to),
      })),
      models: Object.fromEntries(Object.entries(prices).map(([model, price]) => [model, { ...price }])),
    }
  }
  /** @type {Map<string, { mtimeMs: number, size: number, parsed: { days: Map<string, Map<string, number[]>> } }>} */
  const cache = new Map()
  const state = {
    snapshot: undefined,
    refreshing: undefined,
    rate: undefined,
    rateFetchedAt: 0,
    catalog: undefined,
    catalogMtimeMs: 0,
    catalogSize: 0,
    polzaPrices: {},
    polzaHistory: {
      items: new Map(),
      loaded: false,
      syncedAt: 0,
      syncedStartKey: '',
      error: undefined,
    },
  }

  async function refreshRate () {
    if (fixedCnyRub !== undefined) {
      state.rate = { value: fixedCnyRub, date: '', source: 'config' }
      return
    }
    const now = Date.now()
    if (state.rate !== undefined && now - state.rateFetchedAt < 6 * 60 * 60 * 1000) return
    try {
      const rate = await fetchCnyRub(options.rateTimeoutMs ?? 8000)
      state.rate = rate
      state.rateFetchedAt = now
    } catch {
      if (state.rate === undefined) {
        state.rate = { value: 12.43, date: '', source: 'fallback' }
        state.rateFetchedAt = now
      }
    }
  }

  async function refreshCatalog () {
    try {
      const info = await stat(polzaCatalogPath)
      if (state.catalog !== undefined && state.catalogMtimeMs === info.mtimeMs && state.catalogSize === info.size) return
      const catalog = await readPolzaCatalog(polzaCatalogPath)
      state.catalog = catalog
      state.catalogMtimeMs = info.mtimeMs
      state.catalogSize = info.size
    } catch {
      if (state.catalog === undefined) {
        state.catalog = { prices: {}, names: {}, fetchedAt: null, models: 0 }
      }
    }
    const merged = { ...(state.catalog?.prices ?? {}) }
    for (const [id, override] of Object.entries(polzaPriceOverrides)) {
      if (override === null || typeof override !== 'object') continue
      const prompt = Number(override.prompt ?? override.promptPerMillion)
      const completion = Number(override.completion ?? override.completionPerMillion)
      if (!(prompt > 0) || !(completion > 0)) continue
      const cacheRead = Number(override.cacheRead ?? override.cacheReadPerMillion)
      const cacheWrite = Number(override.cacheWrite ?? override.cacheWritePerMillion)
      merged[id] = {
        prompt,
        completion,
        cacheRead: cacheRead > 0 ? cacheRead : prompt,
        cacheWrite: cacheWrite > 0 ? cacheWrite : prompt,
      }
    }
    state.polzaPrices = merged
  }

  async function loadPolzaHistoryCache () {
    const history = state.polzaHistory
    if (history.loaded) return
    history.loaded = true
    try {
      const raw = JSON.parse(await readFile(polzaHistoryCachePath, 'utf8'))
      if (Array.isArray(raw?.items)) {
        for (const entry of raw.items) {
          const item = normalizePolzaHistoryItem(entry)
          if (item !== undefined) history.items.set(item.id, item)
        }
      }
      if (typeof raw?.syncedStartKey === 'string') history.syncedStartKey = raw.syncedStartKey
    } catch {
      // No cache yet, or it is unreadable: the first successful sync fills it.
    }
  }

  async function savePolzaHistoryCache () {
    const history = state.polzaHistory
    try {
      await mkdir(dirname(polzaHistoryCachePath), { recursive: true })
      const tmp = `${polzaHistoryCachePath}.${process.pid}.tmp`
      await writeFile(tmp, JSON.stringify({
        version: 1,
        savedAt: Date.now(),
        syncedStartKey: history.syncedStartKey,
        items: [...history.items.values()],
      }), 'utf8')
      await rename(tmp, polzaHistoryCachePath)
    } catch {
      // A cache is an optimization; the live history remains authoritative.
    }
  }

  /**
   * Sync the actual Polza charges of this API key into memory. A first sync
   * pages through the recent window; later syncs only read the newest pages
   * until they meet a known generation, refreshing its pending/final cost.
   */
  async function syncPolzaHistory () {
    const history = state.polzaHistory
    if (!polzaUsageEnabled) return false
    await loadPolzaHistoryCache()
    const now = Date.now()
    const dayMs = 86_400_000
    const startKey = dayKey(now - (polzaHistoryDays - 1) * dayMs, POLZA_OFFSET_MINUTES)
    const startMs = dayKeyStart(startKey, POLZA_OFFSET_MINUTES)
    let changed = false
    for (const [id, item] of history.items) {
      if (item.createdAt < startMs) {
        history.items.delete(id)
        changed = true
      }
    }
    let apiKey
    try {
      apiKey = await resolvePolzaKey()
    } catch (error) {
      history.error = error instanceof Error ? error.message : String(error)
      return false
    }
    if (apiKey === undefined) {
      history.error = 'no-key'
      return false
    }
    // The window start slides every day, so it cannot signal "new month":
    // a full walk is needed only for a brand-new or empty local cache. After
    // that, newer pages plus pruning keep the trailing window complete.
    const fullSync = history.syncedStartKey === '' || history.items.size === 0
    try {
      let page = 1
      let totalPages = 1
      if (fullSync) {
        do {
          const result = await fetchPolzaHistoryPage({
            baseUrl: polzaApiBase,
            apiKey,
            dateFrom: startMs,
            page,
            limit: POLZA_HISTORY_PAGE_LIMIT,
            timeoutMs: polzaRequestTimeoutMs,
          })
          totalPages = Math.max(1, result.totalPages)
          for (const raw of result.items) {
            const item = normalizePolzaHistoryItem(raw)
            if (item === undefined || item.createdAt < startMs) continue
            const previous = history.items.get(item.id)
            if (previous === undefined || JSON.stringify(previous) !== JSON.stringify(item)) {
              history.items.set(item.id, item)
              changed = true
            }
          }
          page += 1
          if (page > polzaHistoryMaxPages) break
        } while (page <= totalPages)
        history.syncedStartKey = startKey
        changed = true
      } else {
        do {
          const result = await fetchPolzaHistoryPage({
            baseUrl: polzaApiBase,
            apiKey,
            dateFrom: startMs,
            page,
            limit: POLZA_HISTORY_PAGE_LIMIT,
            timeoutMs: polzaRequestTimeoutMs,
          })
          totalPages = Math.max(1, result.totalPages)
          let reachedKnown = false
          for (const raw of result.items) {
            const item = normalizePolzaHistoryItem(raw)
            if (item === undefined || item.createdAt < startMs) continue
            const previous = history.items.get(item.id)
            if (previous !== undefined) {
              reachedKnown = true
              if (JSON.stringify(previous) !== JSON.stringify(item)) {
                history.items.set(item.id, item)
                changed = true
              }
            } else {
              history.items.set(item.id, item)
              changed = true
            }
          }
          page += 1
          if (reachedKnown || page > polzaHistoryMaxPages) break
        } while (page <= totalPages)
      }
      history.syncedAt = Date.now()
      history.error = undefined
      if (changed) await savePolzaHistoryCache()
      return true
    } catch (error) {
      history.error = error instanceof Error ? error.message : String(error)
      return false
    }
  }

  /** Resolve one route to a price list: `{ kind, price, label }` or undefined. */
  function resolveRoute (provider, model) {
    if (providerSet.has(provider)) {
      const price = prices[model]
      if (price === undefined) return undefined
      return { kind: 'deepseek', price, label: model }
    }
    if (polzaProviderSet.has(provider)) {
      const price = state.polzaPrices[model]
      if (price === undefined) return undefined
      const name = state.catalog?.names?.[model]
      return { kind: 'polza', price, label: typeof name === 'string' && name !== '' ? name : model }
    }
    return undefined
  }

  function windowBreakdown (days, keys, rate, polzaKeys = keys, usePolzaHistory = false) {
    const routes = new Map()
    for (const key of keys) {
      const dayRoutes = days.get(key)
      if (dayRoutes === undefined) continue
      for (const [route, bucket] of dayRoutes) {
        let sink = routes.get(route)
        if (sink === undefined) {
          sink = emptyBucket()
          routes.set(route, sink)
        }
        addBucket(sink, bucket)
      }
    }
    const services = new Map()
    const unpriced = new Map()
    const total = { rub: 0, cny: 0, calls: 0, hit: 0, miss: 0, out: 0 }
    for (const [route, bucket] of routes) {
      const separator = route.indexOf('\u0000')
      const provider = route.slice(0, separator)
      const model = route.slice(separator + 1)
      const tokens = bucketTokens(bucket)
      // When the actual Polza ledger is available it replaces the catalog
      // estimate completely, so the same calls are never counted twice.
      if (usePolzaHistory && polzaProviderSet.has(provider)) continue
      const resolved = resolveRoute(provider, model)
      if (resolved === undefined) {
        const entry = unpriced.get(route) ?? { route: `${provider}/${model}`, provider, model, calls: 0 }
        entry.calls += tokens.calls
        unpriced.set(route, entry)
        continue
      }
      const cost = routeCost(bucket, resolved, rate)
      total.rub += cost.rub
      total.cny += cost.cny
      total.calls += tokens.calls
      total.hit += tokens.hit
      total.miss += tokens.miss
      total.out += tokens.out
      let service = services.get(resolved.kind)
      if (service === undefined) {
        service = { id: resolved.kind, label: SERVICE_LABELS[resolved.kind] ?? resolved.kind, rub: 0, cny: 0, calls: 0, hit: 0, miss: 0, out: 0, models: [] }
        services.set(resolved.kind, service)
      }
      service.rub += cost.rub
      service.cny += cost.cny
      service.calls += tokens.calls
      service.hit += tokens.hit
      service.miss += tokens.miss
      service.out += tokens.out
      service.models.push({
        provider,
        model,
        label: resolved.label,
        rub: round(cost.rub, 6),
        cny: round(cost.cny, 6),
        calls: tokens.calls,
        tokens: { hit: tokens.hit, miss: tokens.miss, out: tokens.out },
      })
    }
    let serviceList = [...services.values()]
      .map((service) => ({
        id: service.id,
        label: service.label,
        rub: round(service.rub, 4),
        cny: round(service.cny, 6),
        calls: service.calls,
        tokens: { hit: service.hit, miss: service.miss, out: service.out },
        models: service.models
          .map((model) => ({ ...model, tokens: { ...model.tokens } }))
          .sort((left, right) => right.rub - left.rub),
      }))
      .sort((left, right) => SERVICE_ORDER.indexOf(left.id) - SERVICE_ORDER.indexOf(right.id))
    if (usePolzaHistory) {
      const actual = summarizePolzaHistory(
        state.polzaHistory.items.values(),
        polzaKeys,
        rate,
        state.catalog?.names ?? {},
      )
      total.rub += actual.rub
      total.cny += actual.cny
      total.calls += actual.calls
      total.hit += actual.tokens.hit
      total.miss += actual.tokens.miss
      total.out += actual.tokens.out
      if (actual.calls > 0) {
        serviceList = [...serviceList, actual]
          .sort((left, right) => SERVICE_ORDER.indexOf(left.id) - SERVICE_ORDER.indexOf(right.id))
      }
    }
    const unpricedRoutes = [...unpriced.values()].sort((left, right) => right.calls - left.calls)
    return {
      rub: round(total.rub, 4),
      cny: round(total.cny, 6),
      calls: total.calls,
      tokens: { hit: total.hit, miss: total.miss, out: total.out },
      services: serviceList,
      unpriced: {
        calls: unpricedRoutes.reduce((sum, entry) => sum + entry.calls, 0),
        routes: unpricedRoutes,
      },
    }
  }

  async function parseFile (path, mtimeMs, size) {
    const buffer = await readFile(path)
    let text
    if (path.endsWith('.zstd')) {
      text = decodeSessionArtifact(buffer)
    } else {
      text = buffer.toString('utf8')
    }
    return { mtimeMs, size, parsed: parseSessionText(text, { utcOffsetMinutes }) }
  }

  function mergeParsed (acc, parsed) {
    for (const [key, routes] of parsed.days) {
      let target = acc.days.get(key)
      if (target === undefined) {
        target = new Map()
        acc.days.set(key, target)
      }
      for (const [route, bucket] of routes) {
        let sink = target.get(route)
        if (sink === undefined) {
          sink = emptyBucket()
          target.set(route, sink)
        }
        addBucket(sink, bucket)
      }
    }
  }

  function buildSnapshot (aggregate) {
    const now = Date.now()
    const periods = accountingPeriodKeys(now, utcOffsetMinutes)
    const polzaPeriods = accountingPeriodKeys(now, POLZA_OFFSET_MINUTES)
    const usePolzaHistory = options.polzaUsage !== false && state.polzaHistory.syncedAt > 0
    const rate = state.rate?.value ?? 0
    const byDay = []
    for (const key of periods.byDay) {
      const day = windowBreakdown(aggregate.days, [key], rate, [key], usePolzaHistory)
      byDay.push({ date: key, rub: day.rub, cny: day.cny, calls: day.calls })
    }
    const todayTotals = windowBreakdown(aggregate.days, periods.today, rate, polzaPeriods.today, usePolzaHistory)
    const weekTotals = windowBreakdown(aggregate.days, periods.week, rate, polzaPeriods.week, usePolzaHistory)
    const monthTotals = windowBreakdown(aggregate.days, periods.month, rate, polzaPeriods.month, usePolzaHistory)
    return {
      status: 'ready',
      currency: 'RUB',
      generatedAt: Date.now(),
      offsetMinutes: utcOffsetMinutes,
      rates: {
        cnyRub: rate,
        cnyRubDate: state.rate?.date ?? '',
        source: state.rate?.source ?? 'fallback',
      },
      tariff: buildTariff(Date.now()),
      prices: Object.fromEntries(Object.entries(prices).map(([model, price]) => [model, { ...price }])),
      polza: {
        catalogPath: polzaCatalogPath,
        models: state.catalog?.models ?? 0,
        priced: Object.keys(state.polzaPrices).length,
        fetchedAt: state.catalog?.fetchedAt ?? null,
        source: usePolzaHistory ? 'history' : 'estimate',
        syncedAt: state.polzaHistory.syncedAt > 0 ? state.polzaHistory.syncedAt : null,
        generations: state.polzaHistory.items.size,
        stale: usePolzaHistory && state.polzaHistory.error !== undefined,
        error: state.polzaHistory.error ?? null,
      },
      totals: {
        today: todayTotals,
        week: weekTotals,
        month: monthTotals,
      },
      services: monthTotals.services,
      models: monthTotals.services
        .flatMap((service) => service.models)
        .sort((left, right) => right.rub - left.rub),
      byDay,
      untracked: monthTotals.unpriced,
    }
  }

  async function writeSummary (snapshot) {
    if (!writeSummaryFile) return
    const body = `${JSON.stringify(snapshot)}\n`
    for (const path of summaryPaths) {
      try {
        await mkdir(dirname(path), { recursive: true })
        const tmp = `${path}.${process.pid}.tmp`
        await writeFile(tmp, body, 'utf8')
        await rename(tmp, path)
      } catch {
        // The panel keeps working from a copy another path serves.
      }
    }
  }

  async function runRefresh () {
    await refreshRate()
    await refreshCatalog()
    await syncPolzaHistory()
    const files = await listSessionFiles(sessionsRoot)
    const aggregate = { days: new Map() }
    const seen = new Set()
    for (const path of files) {
      let info
      try {
        info = await stat(path)
      } catch {
        continue
      }
      if (!info.isFile()) continue
      seen.add(path)
      const cached = cache.get(path)
      if (cached !== undefined && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
        mergeParsed(aggregate, cached.parsed)
        continue
      }
      try {
        const parsed = await parseFile(path, info.mtimeMs, info.size)
        cache.set(path, parsed)
        mergeParsed(aggregate, parsed.parsed)
      } catch {
        // A concurrently written or malformed artifact is retried next refresh.
      }
    }
    for (const path of cache.keys()) {
      if (!seen.has(path)) cache.delete(path)
    }
    state.snapshot = buildSnapshot(aggregate)
    await writeSummary(state.snapshot)
  }

  return {
    dshHome,
    summaryPath: primarySummaryPath,
    /**
     * Refresh the snapshot from the session logs.
     * @param {boolean} [force] - ignore an in-flight refresh.
     * @returns {Promise<object>} the fresh snapshot.
     */
    refresh (force = false) {
      if (state.refreshing !== undefined && !force) return state.refreshing
      const run = runRefresh()
        .then(() => state.snapshot)
        .finally(() => {
          state.refreshing = undefined
        })
      state.refreshing = run
      return run
    },
    /**
     * The latest snapshot, or a warming stub before the first refresh finishes.
     * @returns {object}
     */
    getSnapshot () {
      if (state.snapshot !== undefined) return state.snapshot
      const empty = () => ({
        rub: 0,
        cny: 0,
        calls: 0,
        tokens: { hit: 0, miss: 0, out: 0 },
        services: [],
        unpriced: { calls: 0, routes: [] },
      })
      return {
        status: 'warming',
        currency: 'RUB',
        generatedAt: 0,
        offsetMinutes: utcOffsetMinutes,
        rates: { cnyRub: state.rate?.value ?? 0, cnyRubDate: '', source: state.rate?.source ?? 'pending' },
        tariff: buildTariff(Date.now()),
        prices: {},
        polza: {
          catalogPath: polzaCatalogPath,
          models: 0,
          priced: 0,
          fetchedAt: null,
          source: 'estimate',
          syncedAt: null,
          generations: 0,
          stale: false,
          error: null,
        },
        totals: { today: empty(), week: empty(), month: empty() },
        services: [],
        models: [],
        byDay: [],
        untracked: { calls: 0, routes: [] },
      }
    },
  }
}

// Standalone verification entry: node spend-core.js
if (process.argv[1] !== undefined) {
  const { pathToFileURL } = await import('node:url')
  if (import.meta.url === pathToFileURL(process.argv[1]).href) {
    const meter = createSpendMeter()
    const snapshot = await meter.refresh(true)
    console.log(JSON.stringify(snapshot, null, 2))
  }
}
