[Summary](#summary) · Print

# Q4 latency *report*

p99 latency dropped by **18%** after the cache change in `edge/cache.ts`.\
See details below.

## Summary

- Reads are faster

  - Cold reads: −30%
  - Warm reads: −5%
- Writes are unchanged.

  We did not touch them.

3. Third
4. Fourth

## Numbers

*Latency by region (ms)*

| Region | p50 | p99 |
| --- | --- | --- |
| us-east | 12 | 80 |
| eu \| west | 15 |  |

## How

```ts
const hit = cache.get(key);
if (hit) return hit;
```

> Measure first.
>
> Then optimise.

![p99 over time](/assets/ast_0123456789ab)

*p99 over the quarter*

![](chart.png)

**Raw data**

Available on request.

Fish & chips <3 ~~old~~ new [docs](https://example.com/docs).

---

Loose text in a div with a span
