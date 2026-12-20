# Workloads: hobby and medium apps

What load one blobgres database handles on Cloudflare, how it was measured, and what changed because
of it. One database is one Durable Object: single-threaded Postgres with 128MB of memory.

## Profiles

Schema for both: `users`, `posts` (user_id, title, body, created_at, views), `comments`
(post_id, user_id, body, created_at), foreign keys, indexes on the foreign keys and `created_at`, a
pg_trgm index and a pg_textsearch BM25 index on `posts.title`, and `docs(id, emb vector(384))` with an
HNSW cosine index. `sessions` (uuidv7 id, user_id, sha256 token hash from pgcrypto) has one row per
user, and `post_stats` is a pg_ivm view of comments per post, kept current by every comment insert.
pg_stat_statements is enabled; `bench/workload.ts` prints its top statements at the end.

| | Hobby | Medium |
|---|---|---|
| users / posts / comments | 1k / 10k / 50k | 50k / 500k / 2M |
| Database size | 42MB | ~800MB |
| Embeddings | 5k × 384-d | 20k × 384-d (more stops loading, see Limits) |
| Peak load | 5 req/s | 50 req/s |

The tiny profile (100 / 1k / 5k rows, 500 embeddings, 5 req/s) is for smoke runs and the benchmark test.

Request mix, each one HTTP request:

| Op | Share | SQL |
|---|---|---|
| get post | 30% | post by primary key |
| user's posts | 18% | `where user_id = $1 order by created_at desc limit 20` |
| post with comments | 14% | the post's latest 20 comments with author names (join) |
| feed | 9% | latest 20 posts with author names |
| add comment | 9% | insert, which also updates `post_stats` (pg_ivm) |
| check session | 5% | session and user by `token_hash = digest($1, 'sha256')` (pgcrypto) |
| bump views | 5% | update by primary key |
| title search | 3% | `title ilike '%word%'` (trigram index) |
| bm25 search | 2% | `order by title <@> to_bm25query($1, 'posts_title_bm25') limit 10` (pg_textsearch) |
| comment count | 2% | `post_stats` row by post id |
| similar docs | 2% | KNN top 10 on the HNSW index |
| new session | 1% | insert with a `uuid_generate_v7()` key and a hashed `gen_random_bytes` token |

## Running it

```bash
bun bench/workload.ts https://<worker>.workers.dev $BLOBGRES_TOKEN --profile hobby   # or medium, tiny
#   --db name --keep (don't destroy it after) --skip-seed or --finish-seed (indexes only, after a load that stopped)
#   --docs N --seconds 20 --conc 1,4,16 --rate 5
```

It seeds the database over the HTTP API, runs the mix closed-loop at each concurrency and open-loop at
the profile's rate, and prints JSON lines: per-op p50/p95/p99 from the client, the same from
`Server-Timing` (time inside Cloudflare, database included), and the database's `status()` before and
after. Local `wrangler dev` is fine for debugging it, not for numbers: local workerd doesn't enforce the
128MB limit or the 30s write limit.

## Benchmark test

`test/cloudflare-bench.test.ts` runs the same mix (`bench/mix.ts`) as a test: it seeds the tiny
profile with 100 embeddings, runs closed loops at concurrency 1 and 8 and an open loop at twice the
profile rate, then destroys the database. It fails on any error, on a response without
`Server-Timing`, on an open loop that falls behind its rate, on a replication error, or when
`post_stats` no longer matches a full count of comments after the concurrent inserts.
`bun run verify` runs it against local workerd, where it takes ~10s.

```bash
bun test test/cloudflare-bench.test.ts                     # BLOBGRES_URL, default http://127.0.0.1:8787, token dev-token
BLOBGRES_BENCH_URL=https://<worker>.workers.dev BLOBGRES_BENCH_TOKEN=$BLOBGRES_TOKEN \
  BLOBGRES_BENCH_SECONDS=10 bun test test/cloudflare-bench.test.ts
#   BLOBGRES_BENCH_PROFILE=tiny|hobby|medium  BLOBGRES_BENCH_DOCS=N
#   BLOBGRES_BENCH_VERBOSE=1 (print every JSON line)  BLOBGRES_BENCH_OUT=file.json (write them)
```

It prints one JSON line with each run's req/s, client and server p50/p95/p99. A run against a fresh
Worker deployed from `example/` with all 19 default extensions (Dec 2026, 10s per run, same client
machine as below):

| Run | req/s | client p50 | server p50 | server p95 | server p99 | errors |
|---|---|---|---|---|---|---|
| closed, c=1 | 13.6 | 71ms | 39ms | 72ms | 88ms | 0 |
| closed, c=8 | 86.2 | 82ms | 47ms | 76ms | 96ms | 0 |
| open loop, 10/s | 10 | 65ms | 38ms | 63ms | 120ms | 0 |

The previous mix (no extension ops, 14 extensions) measured 13.2 / 98.1 / 9.9 req/s with server p50
39 / 43 / 42ms on the same setup.

A Worker's clock moves in whole milliseconds and only across I/O, so server times are whole numbers; they still cover the Durable Object, which the Worker awaits.
The same clock runs Postgres inside the Durable Object, so on Cloudflare pg_stat_statements counts
calls correctly but reports 0ms for `total_exec_time` and `mean_exec_time`. Its times are real on the
Bun host and Fly. On local
workerd server time rounds to 0–2ms; those numbers catch regressions, not Cloudflare's speed.

## Results (Cloudflare, Dec 2026)

Client latency from the machine that ran these was ~110ms higher than server time: that is the network
to Cloudflare's edge (`/healthz`, which touches no database, took ~115ms). An app running near the
database pays a few ms of that. Server time includes the Worker to Durable Object hop, ~25ms for a
`select 1` in these runs.

Hobby with the extension mix and all 19 extensions (20s per run, `--conc 1,16,64`):

| Run | req/s | server p50 | p95 | p99 | errors |
|---|---|---|---|---|---|
| open loop, 5/s | 5 | 32ms | 60ms | 102ms | 0 |
| closed, c=1 | 14.3 | 37ms | 68ms | 109ms | 0 |
| closed, c=16 | 187 | 47ms | 68ms | 79ms | 0 |
| closed, c=64 | 438 | 95ms | 145ms | 158ms | 0 |

Server p50 per op at c=16: reads 42–47ms (get post 43, BM25 search 44, comment count 45, check session
47, similar docs 47), writes 57–60ms (bump views 57, add comment 59, new session 60). Keeping
`post_stats` current doesn't show up next to the storage commit: add comment and bump views, which
touches no view, differ by 2ms. Seeding took 58s, 47s of it the 5k embeddings; the BM25 index took
0.8s and `create_immv` 0.4s. WASM heap 83MB and chunk cache 16MB after the seed's `analyze`.

The earlier hobby run (Dec 2026, previous mix, 14 extensions) measured 5 / 6.9 / 100 / 264 req/s with
server p50 34 / 42 / 51 / 122ms, WASM heap 66MB and chunk cache 30MB. I didn't rerun that build, so
I can't separate Cloudflare variance from code changes between the two runs.

Medium, two databases seeded on the final configuration (each run 20s per row):

| Run | `medium4` (782MB) | | | `medium5` (847MB) | | |
|---|---|---|---|---|---|---|
| | req/s | server p50 | p95 | req/s | server p50 | p95 |
| open loop, 50/s | 49.7 | 49ms | 812ms | 49.4 | 78ms | 1,772ms |
| closed, c=1 | 8 | 28ms | 60ms | 4.5 | 44ms | 87ms |
| closed, c=16 | 65 | 65ms | 500ms | 57 | 81ms | 496ms |
| closed, c=64 | 104 | 501ms | 960ms | 72 | 780ms | 1,234ms |

No errors in any run. It sustains 50 req/s, but the tail misses the 100ms p95 target. The database is
~800MB against ~62MB of memory, so random lookups miss the caches (40–50k chunk reads per ~5k requests)
and the Durable Object queues requests behind them. Similar-docs searches take ~400ms: the HNSW index no
longer fits. `medium4` was loaded and indexed in several manual passes; `medium5` is one
`--profile medium` run, so I trust its numbers more.

Medium again with the extension mix and all 19 extensions (`wl-medium-ext`, 850MB, 20s per run). The
profile leaves out the BM25 index and its op (see below):

| Run | req/s | server p50 | p95 | p99 | errors |
|---|---|---|---|---|---|
| open loop, 50/s | 49.3 | 205ms | 4,549ms | 5,348ms | 0 |
| closed, c=1 | 4.8 | 82ms | 132ms | 592ms | 0 |
| closed, c=16 | 51.6 | 121ms | 414ms | 452ms | 0 |
| closed, c=64 | 89.8 | 531ms | 1,058ms | 1,087ms | 0 |

Same picture as `medium5`: at c=16 every op's server p50 sits at 113–128ms because requests queue behind
chunk reads (4.6k during the load), and similar docs take ~350ms. `post_stats` costs nothing visible:
add comment 128ms, bump views 126ms. The open loop kept the rate but its tail is worse than `medium5`'s;
this run started on a cold cache right after the seed, and I haven't rerun it to see how much of that is
variance.

Seeding it hit two resets. The first foreign key passed the storage timeout once and went through on
the `--finish-seed` rerun (5s). A BM25 index on `posts.title` (500k rows) went over the 128MB isolate
limit twice. Locally the same build grows PGlite's heap from 128MB to 266MB; building the index first
and loading in 50k-row batches still peaks at 184MB, and neither `maintenance_work_mem=4MB` nor
`pg_textsearch.memtable_cache_enabled=off` gets it lower (`pg_textsearch.memory_limit=8MB` stops
Postgres from starting). BM25 fits at hobby size (10k titles, 0.8s); on Cloudflare keep it to tables
well under 500k rows. `create_immv` over 2M comments took 8.9s.

Seeding `medium5` took: users 1s, posts 14s, comments 39s, 20k docs 308s, foreign keys 14s, btree
indexes 18s, trigram index 9s, analyze and checkpoint 15s. The first attempt ran all three foreign
keys in one request, passed 30s and reset; the script now sends one statement per request and
`--finish-seed` resumes after the load. During the index builds the WASM heap grew from 66MB to 95MB and
the chunk cache shrank from 29MB to 16MB to stay inside the budget.

## Fly.io (Dec 2026)

`bun run deploy:fly` defaults: one shared-cpu-1x Machine with 1GB in `sjc`, commits journaled to Tigris.

Hobby:

| Run | `BLOBGRES_MEMORY_MB` | req/s | server p50 | p95 | p99 |
|---|---|---|---|---|---|
| open loop, 5/s | unset | 5 | 2.1ms | 85ms | 136ms |
| closed, c=16 | unset | 69 | 84ms | 215ms | 300ms |
| closed, c=64 | unset | 53 | 372ms | 2,075ms | 2,733ms |
| open loop, 5/s | 600 | 5 | 1.2ms | 82ms | 191ms |
| closed, c=16 | 600 | 77 | 70ms | 174ms | 212ms |
| closed, c=64 | 600 | 231 | 130ms | 207ms | 273ms |

No errors. Reads take 1–3ms in the process; a write waits ~80ms for its journal append to Tigris, and a
read that arrives while an append is in flight waits for it too (it may have seen that write). With
the budget the chunk cache holds the whole database: 648 chunk reads in a run instead of 12,560.

Medium did not finish on Fly:

- With `BLOBGRES_MEMORY_MB=600` per tenant, opening a second tenant ran the 1GB Machine out of memory
  (`Out of memory: Killed process (bun)`, anon-rss 885MB). The budget is now the host's, split between
  open tenants, and `deploy:fly` sets it to 60% of the Machine.
- The load ran into Fly's shared-CPU quota. Users, posts and comments took 1s, 10s and 33s, then the
  vector inserts slowed to ~110s per 1,000 (Cloudflare: ~15s). `/proc/stat` over 10s showed 95%
  steal: the Machine was getting ~9% of a core once its burst balance ran out. I stopped at 14k of
  20k vectors. A sustained load like this needs a performance Machine; I haven't measured one.

## What changed

| | Before | After |
|---|---|---|
| Hobby ceiling (c=64) | 128 req/s | 264 req/s |
| Hobby similar docs, server p50 at c=16 | 221ms | 56ms |
| 1,000 HNSW inserts at 12k vectors (Bun, local) | 60s, 9,600 chunk writes | 4s, 170 |

- **`shared_buffers` takes a third of the memory budget** (32MB on Cloudflare, was 8MB). With 8MB,
  random writes to an index bigger than that (HNSW inserts, foreign-key row locks) evict a dirty page per
  row, and every eviction rewrites a 64KB chunk. In `shared_buffers` dirty pages coalesce at 8KB until a
  checkpoint.
- **The chunk cache is sized from what the heap leaves** (`BLOBGRES_MEMORY_MB`, 96 on Cloudflare), checked
  after every request. A fixed 16MB cache left hobby's 42MB database missing on a quarter of reads; a
  fixed large one would run out of memory once the heap grows during an index build.
- **`Server-Timing` on every response**, so client latency splits into network and server.

## Limits

- **~30s per writing request.** Cloudflare resets the Durable Object when a request has written and is
  still running after ~30s ("Durable Object storage operation exceeded timeout"). Measured: 500k narrow rows
  in one `INSERT ... SELECT` took 24.5s and worked; 1M failed at 34s. The error doesn't say whether the
  write committed: six 250-row inserts that each returned it all committed, and some ran 45s before
  failing. Check before retrying. The first request after a reset replays WAL and can fail the same way
  once.
- **Bulk loads.** Load, then add foreign keys: with the keys in place, each inserted child row locks its
  parent row and rewrites a random parent page. 50k comments into a 200k-row `posts` wrote 49,871 chunks
  with the key and 206 without.
- **Vectors.** An HNSW index over 384-d vectors can't be built after loading on Cloudflare once it takes
  more than ~30s (it's one statement); create it on the empty table and insert in batches. Inserts slow
  as the graph outgrows memory: 250 per request took 5–8s at 20k vectors and over 30s at ~24k, where
  loading stopped. 50k 384-d vectors (an ~85MB graph) don't fit one Durable Object; `halfvec` halves it.

## Checklist

- [x] bench/workload.ts
- [x] test/cloudflare-bench.test.ts: the mix in `bun run verify`, or against a deployed Worker
- [x] Hobby on Cloudflare: baseline, then cache and shared_buffers changes
- [x] Medium on Cloudflare: loads within the 30s limit, sustains 50 req/s
- [ ] Medium p95 under 100ms: needs more memory than a Durable Object has, or a smaller working set
- [x] Results and limits in README
- [x] Hobby on Fly, with and without a memory budget
- [ ] Medium on Fly: rerun on a performance-1x Machine
