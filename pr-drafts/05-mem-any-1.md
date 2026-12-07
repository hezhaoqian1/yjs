# PR 5: `perf(memory): compact single-element ContentAny without wrapper array`

> **Submission Status**: **Ready for Upstream Submission (`yjs/yjs` `main` @ `15b0a62` / `@y/y` `14.0.0-rc.30`)**
> **Standalone Patch**: [`pr-drafts/patches/05-mem-any-1.patch`](patches/05-mem-any-1.patch) (`3 files`, `+237 / -19` lines, `11.0 KB`, zero dependencies, zero wire-format changes)
> **Independent Verification on Clean `15b0a62`**: `git apply --check` `0` | `markdownlint` `0` | `standard` `0` | `tsc` `0` | `PRODUCTION=1 tsc --noEmit false` (`dist/src/index.d.ts`) `0` | `dpdm --circular` `0` | `NODE_ENV=development ./tests/index.js --repetition-time 50` **`353 / 353 PASS` (`1m14s`, default `33.39s`)** | V1 & V2 SHA-256 **100% bit-exact**

---

<!-- BEGIN COPY-PASTEABLE GITHUB PR DESCRIPTION -->

## Summary

Eliminates per-item `[val]` wrapper `Array` + backing `FixedArray` allocations for length-1 `ContentAny` instances while preserving 100% of `ContentAny`'s public API (`arr`, `getContent`, `getLength`, `copy`, `splice`, `mergeWith`, `write`), dev-mode `deepFreeze` invariants, copy-on-write safety, and V1/V2 wire-format bit-exactness.

### Why This Matters

In real-world structured Yjs documents (maps/attributes, JSON comments, attributed trees, and scalar `YArray` entries), the overwhelming majority of `ContentAny` items have **`length === 1`**:

1. **Direct creation (`nodeMapSet`, single-element inserts)**: `new ContentAny([val])` retains 3 separate V8 objects (`40 B` `ContentAny` + `32 B` `Array` + `24 B` `FixedArray` = `96 B`, i.e. **`56 B` of wrapper overhead** per item).
2. **Decoding (`readContentAny`)**: Upstream builds `const cs = []; for (let i = 0; i < len; i++) cs.push(decoder.readAny())`. On V8, pushing 1 element into an empty `[]` allocates a default growth-floor `FixedArray` (~16–18 slots), costing **`~176 B` of retained wrapper overhead per decoded length-1 `ContentAny`**!

Storing length-1 values directly in a monomorphic 2-slot `ContentAny` (`_d`, `_f`) removes this overhead completely without changing the wire format or breaking external callers that inspect `.arr`.

---

## Design & Changes (`3 files`, `+237 / -19`)

- **`src/structs/Item.js`** (`+222 / -16`):
  - Uses a single monomorphic 2-slot V8 hidden class on `ContentAny`:
    - `this._d`: stores the single scalar value directly when `(_f & 1) === 0`, or the backing `Array<any>` when `(_f & 1) === 1`.
    - `this._f` (Smi bitfield): bit 0 (`1`) = `IS_ARRAY`, bit 1 (`2`) = `IS_SHARED` (copy-on-write guard for externally aliased or dev-frozen arrays).
  - Adds internal factory `createContentAny1(val)` using a private sentinel (`_contentAnySingleSentinel`) so compact and array-backed `ContentAny` instances share the exact same V8 hidden class (`40 B` shallow size), while still calling `object.deepFreeze(val)` in `isDevMode`.
  - Preserves backwards compatibility:
    - `get arr ()`: lazily materializes `[this._d]`, freezes in `isDevMode`, caches as `_d`, and marks `IS_SHARED` (`_f = 3`).
    - `set arr (val)`: preserves `isDevMode` `object.deepFreeze(val)` and sets `_f = 3`.
    - `getContent ()`: returns `[this._d]` (frozen in `isDevMode`) **without** mutating `_d` back into an array, so reading attributes or serializing never re-inflates retained heap.
    - `copy ()`, `mergeWith (right)`, `splice (offset)`, `write (encoder, offset, offsetEnd)`: handle both compact and array modes directly, preserving exact `Array#slice` semantics for edge-case offsets (`0`, negative, fractional, `NaN`, `Infinity`) and CoW isolation when arrays are shared or passed in by callers.
- **`src/ynode.js`** (`+10 / -2`):
  - Uses `createContentAny1(...)` on the four length-1 creation sites: `readContentAny` (when `len === 1`; keeps DoS-safe `[]` + `.push()` loop for `len !== 1`), `nodeMapSet`, `insertContentHelper` (`j - i === 1`), and `typeListInsertGenericsAfter` (`jsonContent.length === 1`).
- **`src/utils/updates.js`** (`+5 / -1`):
  - Updates `createObfuscator` to overwrite `c._d = i` in-place when `(c._f & 1) === 0` instead of materializing `c.arr`.

---

## Benchmarks (Standalone Directly on Clean `main` `15b0a62`)

### Tested Scenarios

1. **`maps50k` (self-contained, reproducible below)**: A single `Y.Node` populated with `50,000` scalar attributes (numbers, short strings, booleans), encoded to V2 and cold-loaded into a fresh `Y.Doc({ gc: true })`. Models large key-value / JSON / spreadsheet metadata maps.
2. **`tree2k` (self-contained, reproducible below)**: `2,000` attributed `<p>` `Y.Node` children authored across `18` clients, each carrying `4` scalar attributes (`align`, `style`, `author`, `checked`) plus text content (`8,000` len-1 `ContentAny` items), cold-loaded from V2. Models structured block editors (ProseMirror / Notion-like documents).
3. **`doc2` (real-scale corpus)**: `45,000` nested paragraphs with map attributes + rich text (`790,917` structs, `12.71 MB` V2).
4. **`doc3` (real-scale corpus)**: Large CJK document + `30,000` JSON comments (`222,035` structs, `29.74 MB` V2).

Measured in isolated subprocesses (`Node.js v24.19.0`, `win32-x64`, `--expose-gc`, `NODE_ENV` unset), **5 balanced interleaved rounds** (alternating `vanilla -> patch` / `patch -> vanilla` per round), reporting medians after double GC (`global.gc(); global.gc()`):

| Fixture | Vanilla `15b0a62` Retained Heap | `+ PR #5` Retained Heap | Retained Heap Delta | Post-Read Retained Heap | V2 Apply Wall (5-rd med) | V2 Apply CPU (5-rd med) | V1 / V2 Wire SHA-256 |
|---|---:|---:|---:|---:|---:|---:|:---:|
| **`maps50k`** *(50k scalar `YNode` attrs, self-contained)* | `21.99 MB` | **`13.60 MB`** | **`-8.39 MB` (`-38.2%`)** | `13.61 MB` | `109.2 → 96.2 ms` (**`-11.9%`**) | `188.0 → 187.0 ms` (`-0.5%`) | **EXACT** (`6f75854f...` / `ab625669...`) |
| **`tree2k`** *(2k attributed `<p>` nodes, 18 clients, self-contained)* | `5.75 MB` | **`4.34 MB`** | **`-1.41 MB` (`-24.5%`)** | `4.32 MB` | `29.8 → 34.4 ms` *(+4.6 ms jitter)* | `109.0 → 93.0 ms` (**`-14.7%`**) | **EXACT** (`3a6f855d...` / `b131a0e1...`) |
| **`doc2`** *(45k nested paras, `791k` structs, real corpus)* | `221.25 MB` | **`218.30 MB`** | **`-2.96 MB` (`-1.3%`)** | `218.43 MB` | `2895.6 → 2395.2 ms` (**`-17.3%`**) | `2890.0 → 2906.0 ms` (`+0.55%`) | **EXACT** (`cd7e8c5d...` / `2575704c...`) |
| **`doc3`** *(CJK + 30k JSON comments, `222k` structs, real corpus)* | `74.12 MB` | **`69.07 MB`** | **`-5.05 MB` (`-6.8%`)** | `66.11 MB` | `533.5 → 529.5 ms` (`-0.7%`) | `1125.0 → 1124.0 ms` (`-0.1%`) | **EXACT** (`39ff4715...` / `d1321363...`) |

> Note: Savings per decoded length-1 `ContentAny` are `~176 B` (`8.39 MB / 50k` on `maps50k`, `1.41 MB / 8k` on `tree2k`, `5.05 MB / ~30k` on `doc3`, `2.96 MB / ~17k` on `doc2`) because `readContentAny`'s `[].push(val)` previously retained V8's default growth-floor backing store alongside the `Array` wrapper. Reading attributes (`getAttr`) and re-encoding (`encodeStateAsUpdate` / `V2`) leave retained heap flat (`postRead` column).

---

## Verification & Reproducibility

### 1. Apply Patch & Run All Upstream Gates on Clean `15b0a62`

All unmodified upstream checks from `package.json` pass with zero test modifications (`353 / 353` unaffected):

```bash
# On a clean checkout of upstream yjs/yjs main (15b0a62 / @y/y 14.0.0-rc.30)
git apply --check pr-drafts/patches/05-mem-any-1.patch
git apply pr-drafts/patches/05-mem-any-1.patch

npm run lint   # markdownlint + standard + tsc + dpdm --exit-code circular:1 (all 0)
npm run dist   # PRODUCTION=1 tsc --noEmit false && test -e dist/src/index.d.ts (0)
npm test       # NODE_ENV=development node ./tests/index.js --repetition-time 50 (353 / 353 PASS)
```

### 2. Self-Contained Zero-Dependency Benchmark & Wire-Parity Script

Run the script below on vanilla `15b0a62` and again after applying `05-mem-any-1.patch` (takes ~3 seconds, requires zero external fixtures; measures exact retained bytes freed on `doc.destroy()`):

```bash
node --expose-gc --input-type=module -e "
import crypto from 'node:crypto'
import { performance } from 'node:perf_hooks'
import * as Y from './src/index.js'

const gc = () => { global.gc(); global.gc() }
const sha = u => crypto.createHash('sha256').update(u).digest('hex').slice(0, 16)

const buildMaps50k = () => {
  const src = new Y.Doc({ gc: true })
  src.clientID = 1
  src.transact(() => {
    const root = src.get('root')
    for (let i = 0; i < 50000; i++) {
      root.setAttr('k' + i, i % 3 === 0 ? i : (i % 3 === 1 ? 'v' + i : (i & 1) === 0))
    }
  })
  const v2 = Y.encodeStateAsUpdateV2(src)
  src.destroy()
  return v2
}

const buildTree2k = () => {
  const src = new Y.Doc({ gc: true })
  const root = src.get('root')
  const attrs = ['left', 'center', 'right', 'justify']
  const styles = ['normal', 'quote', 'code', 'callout']
  for (let i = 0; i < 2000; i++) {
    src.clientID = 100 + (i % 18)
    const p = new Y.Node('p')
    p.setAttr('align', attrs[i & 3])
    p.setAttr('style', styles[(i >> 2) & 3])
    p.setAttr('author', 'user_' + (i % 8))
    p.setAttr('checked', (i & 1) === 0)
    p.insert(0, 'Paragraph body text with repeated tokens align center quote ' + (i % 25))
    root.insert(root.length, [p])
  }
  const v2 = Y.encodeStateAsUpdateV2(src)
  src.destroy()
  return v2
}

const warmup = buf => {
  const dw = new Y.Doc({ gc: true })
  Y.applyUpdateV2(dw, buf)
  dw.destroy()
}

const measure = (name, buf) => {
  warmup(buf)
  gc()
  let d = new Y.Doc({ gc: true })
  const c0 = process.cpuUsage()
  const t0 = performance.now()
  Y.applyUpdateV2(d, buf)
  const wallMs = performance.now() - t0
  const cd = process.cpuUsage(c0)
  gc()
  const hLive = process.memoryUsage().heapUsed
  const v1 = sha(Y.encodeStateAsUpdate(d))
  const v2 = sha(Y.encodeStateAsUpdateV2(d))
  d.destroy()
  d = null
  gc()
  const hFreed = process.memoryUsage().heapUsed
  const heapMB = (hLive - hFreed) / 1048576
  console.log(
    name.padEnd(8),
    'retained=' + heapMB.toFixed(2).padStart(5) + ' MB',
    'wall=' + wallMs.toFixed(1).padStart(5) + ' ms',
    'cpu=' + ((cd.user + cd.system) / 1000).toFixed(1).padStart(5) + ' ms',
    'v1=' + v1,
    'v2=' + v2
  )
}

for (const [name, build] of [['maps50k', buildMaps50k], ['tree2k', buildTree2k]]) {
  measure(name, build())
}
"
```

Observed output from the exact script above on clean `15b0a62` (Node `v24.19.0`):

```text
# Vanilla 15b0a62
maps50k  retained=21.23 MB wall=115.4 ms cpu=219.0 ms v1=6f75854f2bd364ab v2=ab625669bdae1235
tree2k   retained= 5.78 MB wall= 30.6 ms cpu= 77.0 ms v1=3a6f855d41d6f90c v2=b131a0e1bc927db7

# 15b0a62 + 05-mem-any-1.patch
maps50k  retained=12.84 MB wall=106.4 ms cpu=140.0 ms v1=6f75854f2bd364ab v2=ab625669bdae1235
tree2k   retained= 4.47 MB wall= 29.7 ms cpu= 47.0 ms v1=3a6f855d41d6f90c v2=b131a0e1bc927db7
```

### 3. Edge-Case Parity Checklist (Verified Under Both `NODE_ENV=development` and Production)

- Lazy `c.arr` materialization caches the returned array, freezes in `isDevMode`, and marks `IS_SHARED` (`_f = 3`).
- `getContent()` never mutates compact `_d` back into an array (`(_f & 1) === 0` preserved).
- `copy()` + `mergeWith()` CoW isolation: mutating a merged `ContentAny` never mutates a caller's original input array or copied sibling.
- `splice(offset)` matches `Array#slice` bit-for-bit on `0, 1, 2, 3, -1, -5, NaN, 0.5, 1.5, Infinity` for both compact (`len=1`) and array (`len>1`) instances.
- `obfuscateUpdate` & `obfuscateUpdateV2` obfuscate both compact and array-backed `ContentAny` without materialization leaks.

<!-- END COPY-PASTEABLE GITHUB PR DESCRIPTION -->

---

### Full-Stack Lab Branch Context (`ai-lab/yjs-hardening`, `caa5af3` → `f0825d9`)

When stacked on top of PR #1–#4 in this lab branch (`f0825d9`, audited by Red-Team Audit R57b `VERDICT: APPROVE` + Suite `9bu`):
- `--tree` (`2,000p`): `3.57 → 3.15 MB` (`-420 KB / -11.8%`, `-15,291` heap nodes).
- `doc2.v2.bin` (5-round solo interleaved A/B): `103.05 → 102.12 MB` (`-0.93 MB`), cold-load V2 `1071.1 → 953.2 ms` (`-11.0%`), `S8` typing `p50` `31.2 → 28.2 µs` (`-9.6%`).
- `perf112p` (`perf-gate.js`): `8.82 → 8.67 / 8.69 MB`, `13/13 PASS`.
