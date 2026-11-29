# png-brutefilter-squeeze

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/satriapertala/png-brutefilter-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/satriapertala/png-brutefilter-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

Lossless PNG re-encoder for make.fun's "Squeeze screenshots into the smallest PNG" bounty:
read each 1280x720 RGBA screenshot that arrives as an uncompressed stored PNG and write the
same pixels back as the smallest valid PNG it can, deterministic, no network.

## Method

- `analyse` — census of the pixels: every pixel opaque? every pixel grey? at most 256 distinct colours?
- Forms screened per image: a palette (colour type 3, transparent entries first in the tRNS, entries
  by count or by luminance) when the image holds at most 256 colours; otherwise the natural channel
  form (grey 0, grey+alpha 4, RGB 2, RGBA 6), with a tRNS colour key when one fully transparent value
  replaces the alpha channel.
- Filters per form: every row unfiltered, each fixed filter 1-4, the minimum-sum heuristic (PNG spec
  12.8), the fewest-distinct-pairs heuristic, and brute force (each row's five trials weighed by a
  level-4 deflate over the preceding 32 KiB as dictionary), the cheapest choice kept.
- The winning filtered data is recompressed at zlib level 9 across four deflate strategies
  (default, filtered, RLE, fixed) and the smallest stream wins, first on a tie.
- One wall across the set of 8, work budgeted not clocked; two executions write identical bytes
  (verified byte-for-byte on the practice set).

Entry point `main.ts` (Node 22, TypeScript stripped natively, Node built-ins only, nothing installed).
Practice-set score at submission time: 702508 of 1,000,000 (house baseline fixed-paeth earns less).

MIT licensed. Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards
