/**
 * Host half of the AI spend meter.
 *
 * Keeps an incrementally refreshed snapshot of DeepSeek spend in CNY/RUB and
 * Polza spend in RUB, writes it to `$DSH_HOME/spend/summary.json` (and
 * `~/.dsh/spend/summary.json` when the Harness home differs), and serves it at
 * `/spend-meter/data.json` for the composer reading and for a daily chat digest.
 *
 * @module @local/dsh-spend-meter
 */

import { homedir } from 'node:os'
import { join } from 'node:path'
import { createSpendMeter } from './spend-core.js'

/** Merge row configuration into the meter options. */
function meterOptions (config) {
  const settings = config ?? {}
  const dshHome = settings.dshHome ?? process.env.DSH_HOME ?? join(homedir(), '.dsh')
  const options = {
    providers: settings.providers,
    prices: settings.prices,
    polzaProviders: settings.polzaProviders,
    polzaPrices: settings.polzaPrices,
    polzaCatalogPath: settings.polzaCatalogPath,
    polzaUsage: settings.polzaUsage,
    polzaBaseUrl: settings.polzaBaseUrl,
    polzaApiKeyEnv: settings.polzaApiKeyEnv,
    polzaHistoryDays: settings.polzaHistoryDays,
    polzaHistoryMaxPages: settings.polzaHistoryMaxPages,
    polzaRequestTimeoutMs: settings.polzaRequestTimeoutMs,
    polzaHistoryCachePath: settings.polzaHistoryCachePath,
    resolvePolzaApiKey: settings.resolvePolzaApiKey,
    utcOffsetMinutes: settings.utcOffsetMinutes,
    fixedCnyRub: settings.fixedCnyRub,
    writeSummaryFile: settings.writeSummaryFile,
    rateTimeoutMs: settings.rateTimeoutMs,
    dshHome,
  }
  const paths = [join(dshHome, 'spend', 'summary.json'), join(homedir(), '.dsh', 'spend', 'summary.json')]
  options.summaryPaths = [...new Set(paths)]
  return options
}

/**
 * Mount the background refresh loop and the data route.
 * @param {import('@deepseek-ai/cordis').Context} ctx - owning plugin context.
 * @param {object} [config] - row configuration from cordis.patch.yml.
 */
export function apply (ctx, config = {}) {
  const settings = config ?? {}
  const services = {}
  ctx.inject(['credentials'], (child) => {
    child.effect(() => {
      services.credentials = child.get('credentials')
      return () => {
        delete services.credentials
      }
    }, 'spend-meter: credentials')
  })
  /**
   * Resolve the Polza key the same way its own plugin does: the profile's
   * credential store first, then the launch environment. The key never enters
   * the snapshot or the logs.
   */
  const resolvePolzaApiKey = async () => {
    const name = typeof settings.polzaApiKeyEnv === 'string' && settings.polzaApiKeyEnv.trim() !== ''
      ? settings.polzaApiKeyEnv.trim()
      : 'POLZA_API_KEY'
    const credentials = services.credentials ?? (typeof ctx.get === 'function' ? ctx.get('credentials') : undefined)
    if (credentials !== undefined) {
      try {
        const hit = await credentials.resolve(name)
        if (hit !== null && typeof hit === 'object' && typeof hit.value === 'string' && hit.value.trim() !== '') {
          return hit.value.trim()
        }
      } catch (error) {
        ctx.logger.warn('spend-meter: cannot read Polza key: %s', error instanceof Error ? error.message : String(error))
      }
    }
    const ambient = process.env[name]
    return typeof ambient === 'string' && ambient.trim() !== '' ? ambient.trim() : undefined
  }
  const meter = createSpendMeter({ ...meterOptions(settings), resolvePolzaApiKey })
  let refreshing
  const refresh = () => {
    if (refreshing !== undefined) return refreshing
    refreshing = meter.refresh()
      .catch((error) => {
        ctx.logger.warn('spend-meter: refresh failed: %s', error instanceof Error ? error.message : String(error))
        return undefined
      })
      .finally(() => {
        refreshing = undefined
      })
    return refreshing
  }
  const seconds = Number(settings.refreshSeconds) > 0 ? Number(settings.refreshSeconds) : 60
  const intervalMs = Math.max(20_000, seconds * 1000)
  ctx.effect(() => {
    const timer = setInterval(() => {
      void refresh()
    }, intervalMs)
    return () => clearInterval(timer)
  }, 'spend-meter: periodic refresh')
  void refresh()

  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() => webCtx.webServer.register({
      kind: 'exact',
      path: '/spend-meter/data.json',
      auth: 'required',
      resource: () => new Response(JSON.stringify(meter.getSnapshot()), {
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        },
      }),
    }), 'spend-meter: data route')
  })
}
