# dsh-spend-cny-rub

AI spend in rubles — and in yuan for DeepSeek — for the [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) composer.

A compact reading sits in the composer's left control row, next to the model seat: today's total spend across **DeepSeek** and **Польза (Polza)**, plus the current DeepSeek tariff (пик / вне пика). A click opens a card with the total, the per-service split, every model separately, the current DeepSeek tariff schedule and per-million prices, the 7- and 30-day totals, the CBR exchange rate and the routes this meter cannot price.

## Install

Requires DeepSeek Harness `^0.3.0-rc.2`.

```sh
# from npm
dsh plugin --profile web add dsh-spend-cny-rub

# or directly from GitHub
dsh plugin --profile web add github:maers1789-beep/dsh-spend-meter
```

In the Desktop app you can also use **Plugins → Add plugin** with the package name, the GitHub address, or a local checkout directory.

## What it counts

- Reads the token usage of every `assistant/message` in this Harness's session logs.
- **DeepSeek** (`deepseek-account`, `deepseek-official`): the official China-platform price list in CNY per 1M tokens, with the off-peak/peak split (peak is Beijing time, Mon–Fri 09:00–12:00 and 14:00–18:00; every other hour is half price). Converted to RUB at the CBR daily rate.
- The current DeepSeek tariff is shown live: a **пик / вне пика** badge in the composer reading, and the schedule, time of the next switch (Moscow time) and prices per 1M tokens (cache hit / miss / output, current and alternate tariff) in the card. Chinese public holidays are not modelled.
- **Польза** (`polza`): the RUB price list from the local Polza catalog, `$DSH_HOME/polza/catalog.json`, which the Polza plugin keeps fresh. Cache-read and cache-write prices are used when the catalog publishes them.
- Totals and breakdown for today, 7 days and 30 days: per service and per model, in RUB, with the yuan equivalent.
- Other routes (for example a direct Anthropic key) are counted and reported as **not priced** — their invoices are in another currency and another account.

Defaults (DeepSeek, CNY per 1M tokens, off-peak / peak):

| Model | Cache hit | Cache miss | Output |
|---|---|---|---|
| deepseek-flash | 0.02 / 0.04 | 1 / 2 | 4 / 8 |
| deepseek-v4-pro | 0.15 / 0.30 | 4.5 / 9 | 13.5 / 27 |

Totals are an estimate from token usage and catalog prices, not a platform invoice.

The snapshot is written to `$DSH_HOME/spend/summary.json` and served at `/spend-meter/data.json` on the local web server.

## Configuration

Optional row configuration in the profile's `cordis.patch.yml`:

```yaml
- id: spend-meter
  config:
    refreshSeconds: 60
    utcOffsetMinutes: 180
    providers: [deepseek-account, deepseek-official]
    polzaProviders: [polza]
    polzaCatalogPath: C:\Users\<user>\.dsh\polza\catalog.json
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
