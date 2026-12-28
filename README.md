# dsh-spend-cny-rub

AI spend in rubles — and in yuan for DeepSeek — for the [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) composer.

A compact reading sits in the composer's left control row, next to the model seat: today's total spend across **DeepSeek** and **Польза (Polza)**, plus the current DeepSeek tariff (пик / вне пика). A click opens a card with the total, the per-service split, every model separately, the current DeepSeek tariff schedule and per-million prices, the calendar-week and calendar-month totals, the CBR exchange rate and the routes this meter cannot price.

## Install

Requires DeepSeek Harness `^0.4.0-rc.1`.

```sh
# directly from GitHub
dsh plugin --profile web add github:maers1789-beep/dsh-spend-meter
```

In the Desktop app you can also use **Plugins → Add plugin** with the GitHub address or a local checkout directory.

## What it counts

- Reads the token usage of every `assistant/message` in this Harness's session logs.
- **DeepSeek** (`deepseek-account`, `deepseek-official`): the official China-platform price list in CNY per 1M tokens, with the off-peak/peak split (peak is Beijing time, Mon–Fri 09:00–12:00 and 14:00–18:00; every other hour is half price). Converted to RUB at the CBR daily rate.
- The current DeepSeek tariff is shown live: a **пик / вне пика** badge in the composer reading, and the schedule, time of the next switch (Moscow time) and prices per 1M tokens (cache hit / miss / output, current and alternate tariff) in the card. Chinese public holidays are not modelled.
- **Польза** (`polza`): the **actual RUB charges** of the Polza API key, read from Polza's generation history (`GET /v1/history/generations`) and cached in `$DSH_HOME/spend/polza-history-cache.json`. This is what Polza debits, including its choice of upstream provider and charges made by other apps with the same key. The key is resolved from the profile credential store under `POLZA_API_KEY` (or the `polzaApiKeyEnv` reference), then from the launch environment; it never appears in the snapshot or logs. If the history cannot be read, the meter falls back to the local catalog `$DSH_HOME/polza/catalog.json` and marks the snapshot `source: "estimate"`.
- Totals and breakdown for today, the current week (from Monday) and the current month (from the 1st): per service and per model, in RUB, with the yuan equivalent. Polza's periods start at 01:00 Moscow time (22:00 UTC the day before); DeepSeek estimates use the same boundary by default.
- Other routes (for example a direct Anthropic key) are counted and reported as **not priced** — their invoices are in another currency and another account.

Defaults (DeepSeek, CNY per 1M tokens, off-peak / peak):

| Model | Cache hit | Cache miss | Output |
|---|---|---|---|
| deepseek-flash | 0.02 / 0.04 | 1 / 2 | 4 / 8 |
| deepseek-v4-pro | 0.15 / 0.30 | 4.5 / 9 | 13.5 / 27 |

DeepSeek totals are an estimate from token usage and official tariffs, not a platform invoice. Polza totals are the actual charges from the key's generation history; DeepSeek and the catalog fallback remain estimates.

The snapshot is written to `$DSH_HOME/spend/summary.json` and served at `/spend-meter/data.json` on the local web server.

## Configuration

Optional row configuration in the profile's `cordis.patch.yml`:

```yaml
- id: spend-meter
  config:
    refreshSeconds: 60
    utcOffsetMinutes: 120       # 120 = Polza day boundary at 01:00 MSK; 180 = Moscow midnight
    providers: [deepseek-account, deepseek-official]
    polzaProviders: [polza]
    polzaCatalogPath: C:\Users\<user>\.dsh\polza\catalog.json
    polzaUsage: true            # actual Polza charges from generation history
    polzaApiKeyEnv: POLZA_API_KEY
    polzaBaseUrl: https://polza.ai/api
    polzaHistoryDays: 31
    polzaHistoryMaxPages: 80
    polzaRequestTimeoutMs: 20000
    polzaHistoryCachePath: C:\Users\<user>\.dsh\spend\polza-history-cache.json
    fixedCnyRub: 12.43
    writeSummaryFile: true
    prices:
      deepseek-flash:
        hitOff: 0.02
        hitPeak: 0.04
        missOff: 1
        missPeak: 2
        outOff: 4
        outPeak: 8
    polzaPrices:            # override or add Polza prices, RUB per 1M tokens
      anthropic/claude-opus-5.5:
        prompt: 386.041344
        completion: 1930.20672
        cacheRead: 19.3020672
        cacheWrite: 482.55168
```

## License

MIT
