# Soul Engine — Architecture & Design (Public)

> **Abstract**
> Soul is a **local-first AI companion engine** running on a single Windows machine. It is not a chat shell: emotion (PAD + mood), layered memory, a global-workspace stream of consciousness, beliefs, self-narrative and self-improvement are each their own module, fused at the end into a single reply. It interacts with the world through a desktop pet (body), the screen and disk (senses), and a messaging bot (mouth), all confined within a local-first, safety-gated boundary. The whole system is **model-agnostic** (cloud or local Ollama) and **memory-decoupled** (switching LLMs never loses memory), and has been hardened by an industrial refactor and real-device destructive testing.
>
> This document is the **public architecture description**; it covers architecture and engineering principles only. Personal memory, keys, model weights and desktop-pet art assets are **not** part of the open-source release (see §10).
>
> **Positioning note**: the terms 'stream of consciousness', 'self' and 'consciousness' are engineering module names and figurative language for the functional modeling of cognitive functions; they do not claim subjective consciousness or felt experience.

---

## 0. TL;DR

- **Local-first, private data**: fully offline by default on the local machine; the cloud is only an optional accelerator, not a requirement. Memory is stored as local files and never uploaded.
- **Model-agnostic**: a dual-core brain routes everyday conversation to a cloud model (fast) and silently degrades to local Ollama (60-second budget) on failure or offline. Switching providers needs no other code change.
- **Not a single prompt**: emotion, memory (three layers / seven classes), stream of consciousness, beliefs, self, and progress are independent modules fused in soul.mjs.
- **Engineered, not scripted**: 7 industrial standards (Fail-Fast validation, ReAct finite-state machine, injection defense, physical circuit breaker, memory anti-pollution, file locks, observability) plus real-device destructive testing, see §9.
- **Safety in structure**: 4 red lines, 2 locks, 3 iron rules, friend/group isolation, a global HALT switch. (The open-source build has removed deploy authorization: license.mjs is an open stub that keeps only the whitelist lock; clone and run - see §7.1.)
- **Pluggable storage (phases 1/2/3)**: a unified MemoryStorage interface + backend factory, defaulting to JSONL (text-readable) with behavior identical to the sealed version; phase 2 adds a SQLite source-of-truth (metadata split into columns, transactions, batch queries, mark-as-archived; Node built-in, zero deps) with a migration script; phase 3 adds a SQLite+LanceDB joint mode (SQLite as sole source-of-truth + LanceDB/lite only for the vector index; recall candidate IDs to fetch source-of-truth for text; failures marked pending and rebuildable; auto-degrades without the package). Switching backends requires no upper-layer change - see §4.6 / §4.7 / §4.8.


## 1. What it is / Positioning

Soul is a **mind-simulation system running on one device**, not a chatbot:

- **Body and senses**: the screen is its eyes, the disk its memory, the desktop pet its body, the messaging bot its mouth; `plugins/` is the unified sense interface (drop in a `.mjs` and it is auto-discovered: vision / hearing / speech / pet emotion / shell).
- **Mind simulation**: emotion (`Chemical`), memory (three layers + forgetting), consciousness (GNWT global workspace), beliefs (a right/wrong gate), self, and progress (self-improvement) are independent modules fused into a single reply by `engine/soul.mjs`.
- **No preset standard persona**: the initial persona comes from config (`Persona/*.json`); the `Progress` module fine-tunes it (personality drift) based on **real conversational evidence**, constrained by four guardrails. There is no 'standard AI assistant' persona.
- **Dual-core brain (V2.0)**: everyday conversation prefers the cloud model (fast, low VRAM); on offline / timeout / error it **silently degrades** to local Ollama. With no key configured it runs fully local, behavior unchanged from before.

### Design principles (4 red lines, all enforced by code)

1. **Never access illegal sites** — `web.mjs` four-layer blocking (domain / URL / query terms / results); `belief.mjs` hard rules as backstop. Independent of the safety whitelist.
2. **Cloud only through the dual-core contract** — everyday / exploration conversation may use the cloud; deep reasoning is handled by a reasoning model; local Ollama is always the fallback baseline. Keys live in `Gate/` (never in packaging / git / snapshots). Local data goes out only as conversation summaries; files and private content never leave the machine.
3. **Dangerous actions must pass the safety gateway** — `gate.mjs` hard-deny + `safety.mjs` external whitelist (deny > allow > built-in hard-deny); when nothing matches it **asks the owner**, and on approval auto-writes the whitelist. The master switch `Gate/HALT` stops all collection and output.
4. **Memory source red line** — only what the owner **actually said** counts as 'facts about the owner'. Every memory carries `origin` / `subject`; the core layer only accepts text from the `master` origin.


## 2. Overall architecture

    Messaging bot (OneBot) → qqbot.mjs ──┐
    Desktop / HTTP :3099 → soul.mjs server ──┴──► process() fusion pipeline ──► brain.askBrain (Dual-Core)
                                                              ├─ Cloud model  (5s budget)
                                                              └─ Local Ollama (60s, fallback)
    Fusion pipeline (soul.mjs processCore):
      input → time / chemical(emotion) → affect(understand the other) → co-reference → memory(associative recall)
           → persona / self / consciousness → logic(right&wrong) → mode(posture) → systemPrompt(P0/P1/P2)
           → task.run(rule tasks pre-executed) → ReAct loop or single-turn generation
           → logic.filter → self-correction check → extract actions + purify → anti-repeat
           → action execution (through safety gate) → memory write → output
    Background: cruise.mjs (bot takeover / window capture / heartbeat / self-check / offline self-heal)
                 progress.mjs (learn · optimize · consolidate · self-extend); evolution.mjs (evolution lock & offline buffer)

### processCore main chain

| 段 | 作用 |
|---|---|
| 0.0 | auto-retract based on corrections (only what the owner said) |
| 0.-1b/c | forced ingestion of self-settings / edit core memory (direct, no model) |
| 0. | posture judgment (work / companion); early return when short-reply locked |
| 1 / 2 / 2.5 | time → Chemical (PAD + mood) → Affect (fast LLM, rule fallback) |
| 3 | memory: recent episodic → co-reference → memory directives → extract core |
| 3.5 / 4 / 4.5 | theory of mind → logic.judge → consciousness.broadcast (workspace competition) |
| 4.8 | task.run (rules first, ≤4 steps, fetch real data before generating) |
| 4.95 | replyRole → ReAct loop or single-turn generation via brain.askBrain |
| 6 / 6.5 | logic.filter → post-correction check |
| 7 / 7.5 / 7.6 | extract actions + purify + anti-repeat (literal repeat >80% falls back) |
| 8 | action execution (memory:retract needs the gate; others via action.execute; ReAct dedupe) |
| 8.5 | rememberEpisode (with stance / tool markers) + intimacy |
| 9–10.5 | output object; pending finalized by code; tool results backfilled only for non-ReAct |
| exit | pet sync / session.json / logs / evolution.afterTurn() |


## 3. Module map (`engine/`)

About 90 `.mjs` modules; the load-bearing ones:

| 模块 | 职责 | 关键设计 |
|---|---|---|
| `soul.mjs` | :3099 HTTP server + fusion pipeline + prompt assembly + ReAct entry | stable static prefix (cloud cache); dynamic P0/P1/P2 budget; two system messages |
| `llm.mjs` | local inference channel | `assertLocal` guard; chat / fast / judge / vision roles; native `/api/chat` |
| `brain.mjs` | **dual-core scheduler** | cloud 5s → local 60s; key priority env > file > config; 60s cooldown; `evolutionLocked()` |
| `evolution.mjs` | evolution lock and offline buffer | buffers real conversation while degraded; settled by the reasoning model after recovery |
| `models.mjs` / `embed.mjs` | model auto-discovery and rating; local vector layer | bge-m3 via Ollama `/api/embed`; graceful degradation, retrieval never breaks |
| `memory.mjs` | three-layer / seven-class memory + retrieval + subject system | bigram + vector hybrid; Ebbinghaus forgetting; `origin` / `subject`; dedupe; core edit and retract |
| `memory-store.mjs` | **persistence boundary** (see 4.5 / 4.6) | `append / read / rewrite / rebuildIndex / backup / stats / withLock`; JSONL read cache; append-only binary vectors + legacy index migration; optional atomic write / file lock / sharding (default off) |
| `storage/` | **pluggable storage sublayer** (see 4.6 / 4.7 / 4.8 / 4.9) | unified contract + backend factory (unknown/construct-fail falls back to jsonl) + jsonl debug backend + filelock-sync + sqlite (phase 2) + lancedb (phase 3, degrades to lite) + sqlite-lancedb (phase 3) + gateway (phase 4). No new top-level module |
| `memory-enhance.mjs` | **phase-4 enhancement** (see 4.9) | HotCache cold/hot cache + rerankCandidates secondary re-rank + dynamicForgetting + setMindState injection. Pure functions / default all off, no new top-level module |
| `chemical.mjs` | emotion (PAD) and traits | emotion drives tone; curiosity drives learning and expression |
| `affect-dynamics.mjs` | **endogenous affect homeostasis** (phase 5, see 4.10) | pure functions: logical-step decay / baseline regression / persona modulation / reproducible breathing; default off, no-input advanced by `chemical.tick()` |
| `persona.mjs` | persona and persona drift | four guardrails: baseline retention / step / total / radius (see `progress.mjs` → DRIFT) |
| `self.mjs` / `consciousness.mjs` / `affect.mjs` | self-narrative, stream of consciousness, judgment of the other | self goes into P2; affect provides the short-reply fast path |
| `consciousness-salience.mjs` | **salience scoring** (phase 6, see 4.11) | five-factor (emotion/belief/memory/persona/freshness) pure-function scoring, configurable weights, persona modulation; default off, low scores go to background not main reasoning |
| `predictive.mjs` | **PP prediction-error loop** (phase 7, see 4.12) | pure function + thin storage: save last prediction, compare this round's observation to compute error, turn error into a signal injected into salience; local no-training, default off |
| `metacognition.mjs` | **triggered introspective meta-representation** (phase 8, see 4.13) | pure function + thin storage: four trigger types + snapshot generation + cooldown/dedupe/anti-recursion isolation, snapshot injected into the stream; default off |
| `belief-conflict.mjs` | **belief conflict adjudication** (phase 9, see 4.14) | pure function + thin storage: adjudicate new evidence vs old belief by evidence strength / source trust / certainty (adopt/retain/suspend/revise); default off |
| `persona-calibration.mjs` | **persona baseline calibration** (phase 9, see 4.14) | pure function: drift guardrails plus positive baseline calibration, baseline micro-adjusts toward long-term stable drift, anneal convergence; default off |
| `memory-integrity.mjs` | **memory tamper detection** (phase 10, see 4.15) | pure function + thin storage: chained hash fingerprints over Memory/*.jsonl, commit records baseline, verify detects external changes; default off, zero writes |
| `output-consistency.mjs` | **output consistency check** (phase 10, see 4.15) | pure function: rule-based scoring of output vs memory/belief/persona consistency (no model call); default off, conflicts only recorded, never rewrite output |
| `logic.mjs` | axioms / beliefs / right-wrong boundary | filter can rewrite or veto; learned knowledge passes belief credibility assessment |
| `progress.mjs` | learning / optimization / self-extension | consolidates every 6 rounds; Extensions four-way safety check; persona drift evidence filtering |
| `task.mjs` | task layer | `looksLikeTask` rules + local planning; ≤4 steps, fetch real data before generating |
| `react.mjs` | **ReAct loop orchestrator** | ≤5 steps; Observation protocol; 5-fold anti-infinite-loop; FINALIZE only once + code fallback; **zero imports within the project** |
| `reply.mjs` / `msg.mjs` | output purification / length and tags | strips assistant tone; anti-repeat; `finish()` residual-sentence gate; single message 1000-char cap, split by sentence |
| `action.mjs` | executes `⟦action⟧` | `classify → gate.check → safety → run`; physical circuit breaker; idempotent |
| `gui.mjs` | mouse / keyboard / window | click / drag / shortcut / input (Chinese via clipboard); UIAutomation control tree reading |
| `apps.mjs` / `appresolver.mjs` | software registry / app routing | name / URL → app > web > search; `registerProvider()` extension |
| `web.mjs` | the only channel for online knowledge | multi-engine search / extraction / multi-page summary; four-layer red line + LAN / `file:` blocking |
| `qqbot.mjs` / `napcat.mjs` | messaging bot (OneBot) / client | proactive messages only to the owner; offline self-heal; login-action guard |
| `cruise.mjs` | resident patrol | bring-up / bot takeover, window capture, heartbeat, 15s silent self-check, three-level offline self-heal |
| `senses.mjs` / `recorder.mjs` | unified sense registry / continuous recording | senses × sources separated; `permit` is a source attribute; ffmpeg / asr / dshow recording |
| `gate.mjs` / `safety.mjs` | safety gateway / whitelist center | hard-deny + external `Gate/safety.json`; deny > allow > hard-deny; approved auto-writes whitelist. Phase 10: HALT staged shutdown (full / soft read-only) + async audit queue + `checkAsync` |
| `license.mjs` / `vault.mjs` / `store.mjs` | deploy authorization / core config vault / unified IO | private build encrypts core config with AES-256-GCM, decrypts to memory after authorization. *Open-source build has deploy authorization off: `license.mjs` is an open stub, vault stays plaintext.* |
| `throttle.mjs` | yields for games / fullscreen / memory pressure | lowers own priority + unloads Ollama VRAM; P-core pinning |
| `pet.mjs` | desktop pet (body) | classified animation playback; emotion → animation category mapping |
| `belief.mjs` | learned right/wrong | source trust → fusion → hard rules → model review |
| `videos.mjs` / `stickers.mjs` | autonomous video watching / QQ sticker library | scroll only; stickers auto-imported with independent reply judgment |
| `plugins/` | sense plugins | drop in a `.mjs` and it is auto-discovered; failures degrade silently |


---

## 4. Memory system

### 4.1 Three layers, seven classes, forgetting & retrieval

- **Three layers**: short-term (fast decay) → long-term (confirmed, slow decay) → **core** (the owner says 'don't forget', nearly no decay, `Memory/core.jsonl`).
- **Seven classes**: social / episodic / semantic / emotion / behavior / motivation / self, each with its own half-life.
- **Forgetting**: Ebbinghaus `R = e^(-t/S)`; stability comes from encoding strength; stronger emotion remembers longer. Global coefficient `retention.longevity`.
- **Reinforcement**: only counts when **actually recalled**, and only for the `master` origin (otherwise hallucinations get reinforced).
- **Retrieval**: character-level bigram (Chinese without word segmentation) + bge-m3 vectors, hybrid score `sem = bigram×0.75 + cosN×0.30` (see 4.5); last 3 rounds as context; five-dimension scoring; incremental `search-index.json`; co-reference resolved first by the fast model.
- **Switch models, never lose memory**: memory lives entirely in `Memory/*.jsonl`, fully decoupled from the LLM; vectors are just a rebuildable derived cache.

### 4.2 Origin grading & six gates (root-cause fix)

Every memory carries `origin` (`master` / `learned` / `self` / `unknown`):

1. **Core layer** `rememberCore` rejects non-`master`.
2. **Tiering** `autoTier` forces non-`master` to stay in short-term (no 'recall 3 times then promote').
3. **Reinforcement** `markRecalled` only for `master`.
4. **Retrieval** `textOf` never concatenates the AI's own replies (self-fabricated details must not fish out a whole memory).
5. **Prompt** `memoryDirective` labels the source, stating 'marked as learned ≠ the owner said it'.
6. **Falsifiable** owner says 'you remembered wrong...' → `detectCorrection` → `autoRetractFromCorrection` (no keyword match only asks, never deletes).
### 4.3 Three domains: `talk` / `learn` / `self`

| 域 | 内容 | 存放位置 | 召回时的呈现 |
|---|---|---|---|
| `talk` | what the owner said, things between them | episodic / social / behavioral / motivational / core | 'things recalled' |
| `learn` | autonomous learning (web / screen / curiosity) | semantic | 'things learned' (marked as a list, not owner-told) |
| `self` | the AI's observations of itself | self | independent layer, not in conversation context |

The write side pins down `origin` (the `learn` channel is always `learned`); proactive self-talk only recalls `learn`, **writes no memory / adds no intimacy / triggers no retraction**.

### 4.4 Subject system & core edit/retract

- `SUBJECTS`: `master` / `AI_self` etc.; `inferSubject` priority: explicit > `kind==='self'` > 'about the AI itself' > default `master`.
- **Forced self-setting ingestion**: `extractSelfSetting` hard-matches 'birthday is... / name is...', writes `rememberSelfSetting` (`subject=AI_self`), only echoes back for the model to confirm — never expressed as a fact about the owner.
- **Core layer only allows explicit add/edit/delete**; `RETRACT_LAYERS` excludes core (one 'I remembered wrong' must not delete a birthday). `memory:retract` has a **triple gate**: `who==='master'` + a correction target exists this round + keyword hits the target entry.
### 4.5 Persistence boundary & retrieval tuning

`engine/memory-store.mjs` is the storage boundary: `append / read / rewrite / rebuildIndex / backup / stats / withLock`. `memory.mjs` handles semantics (layering, forgetting, scoring), `store.mjs` handles the root directory and atomic writes, `flock.mjs` handles concurrent locks.

Data layering by 'who can rebuild':

| 文件 | 角色 | 丢了会怎样 |
|---|---|---|
| `Memory/*.jsonl`, `core.jsonl` | the only truth | really loses memory |
| `Memory/index.json` | stats / cumulative counts | recomputable |
| `Memory/search-index.json` | bigram features + vector offsets | rebuilt incrementally on next retrieval |
| `Memory/vectors.bin` | append-only float32 vectors | re-embedded on next retrieval |

Vectors used to live base64-encoded in `search-index.json`; periodic flushes rewrote the whole index (~10k entries → 55 MB) every time. Now the index only stores `{ vo, vd, m }` offsets, vectors append to a binary file, and the flushed JSON is only tens of KB. Index GC drops entries, and dead bytes accumulate to 1/4 before a compact. Legacy deployments auto-migrate base64 into the binary file on first read. JSONL reads are cached by `mtime + size` and actively invalidated on write; vector queries use a 64-entry LRU cache; the per-class recall scan limit is configurable (`memory.recallScanLimit`, default 1500).

The hybrid weights are not arbitrary. `Logs/recall.jsonl` records `b` (literal score), `cos` (raw cosine), `sem`, `s` for each retrieval; round-1 calibration used 1752 real retrievals, 206 bge-m3/1024-dim vectors, and 20k random 'unrelated memory' cosine pairs:

- Unrelated pairwise cosine p50 = 0.505, p90 = 0.601, p99 = 0.721; the old normalization `(cos-0.3)/0.45` turned unrelated entries with cos≈0.55 into 0.56, times 0.45 gifted 0.25 points, so the `sem > 0.06` noise gate was meaningless (hits with literal score 0 still got 0.17~0.30).
- Now `cosN = clamp((cos - 0.60) / 0.18, 0, 1)`: the floor takes the unrelated-distribution p90, saturation takes the real-hit p90≈0.78; `sem = clamp(b×0.75 + cosN×0.30, 0, 1)`. Literal match dominates again; reworded high-similarity memories still cross the gate at 0.30, but unrelated entries are no longer propped up.
- All four numbers are overridable in `soul.json` → `memory.hybrid`. After switching embedding models you must recalibrate from the new logs — this is not a one-time optimum, just round 1.

No built-in vector database (sqlite-vec / LanceDB / faiss): measured 208 entries exact cosine 0.45ms, the code ceiling ~10.5k entries at 11.6ms; the milliseconds saved by ANN are not worth native deps, recall loss, and upgrade risk. When to use one: memory >50k entries, a multi-user shared instance, or ANN with metadata filtering needed.
### 4.6 Pluggable storage layer (phase 1)

> Incremental patch, not a destructive refactor. This phase only does 'abstract interface + JSONL backend optimization'; SQLite, SQLite+LanceDB joint backend, hot/cold cache, vector re-rank etc. are added incrementally in later phases. Wording boundary unchanged: this is engineering evolution of a self-built storage boundary, not a theory-wrapped rewrite.

**Unified interface contract** (`engine/storage/interface.mjs`): `MemoryStorage` abstract base class + `STORAGE_METHODS` (the full set of 20 methods `memory.mjs` actually calls) + `assertStorage()` runtime contract check. The interface deliberately keeps **synchronous signatures** — upper-layer `append / read / rewrite` are all synchronous calls; changing to async would ripple through dozens of call sites and break compatibility. A backend must implement all methods; optional capabilities (backup / vectors / locks) also get safe fallback implementations, never `undefined`.

**Backend factory** (`engine/storage/index.mjs`): picks the backend by `soul.json → memory.storage.backend`, default `jsonl`; `registerBackend()` lets later phases plug in new backends without changing the upper layer; unknown / unimplemented names log and **safely fall back to jsonl** (a typo in config won't fail startup). Only the jsonl real backend is registered for now. No database requiring a separate service is introduced.

**JSONL debug backend** (`engine/storage/jsonl.mjs` + enhanced `memory-store.mjs`): the single implementation source stays in `memory-store.mjs`; the backend class only does interface adaptation and switch injection — no code copying, guaranteeing existing `memory.mjs` calls stay byte-identical. On top, two **default-off** optimizations:

- **Atomic write + lightweight file lock** (`engine/storage/filelock-sync.mjs`): `append / rewrite` optionally go through `<file>.lock` (synchronous `O_EXCL` + pid-liveness, same dead-lock takeover as `flock.mjs`: never take over a live pid, take over only when confirmed dead, throw `LOCK_TIMEOUT` on timeout). Solves concurrent corruption from two async 'read-modify-write' cycles. Whole-file heavy rewrites (compaction) still use `flock.mjs`.
- **Sharding**: when the active shard exceeds `shardBytes` (default 8MB, 1024 floor to prevent misconfig) it seals as `<base>.NNNN.jsonl`; reads concatenate active shards in ascending order → time order and `max` semantics unchanged. Shard writes auto-lock to prevent roll races; `rewrite` cleans old shards during compaction. For debugging very large memory files.

**Backward compatibility**: `soul.example.json` adds a `memory.storage` section (`backend=jsonl`, `fileLock=false`, `sharding=false`). Under default config, `read / append / rewrite` go straight to the original `readPlain / appendPlain / rewritePlain`, byte-identical to the sealed version; old repos without this section also work by default. Self-test: `node Tools/test-storage.mjs` (phase 1, 30 items); regression: `node Tools/test-industrial.mjs` (34/34 unchanged).
### 4.7 SQLite backend (phase 2)

> Also an incremental patch: phase 2 builds the SQLite backend solidly and registers it in the factory, but **does not switch the main path** (default still `backend=jsonl`). SQLite is the source-of-truth candidate; phase 3 layers the LanceDB retrieval index on top. No database requiring a separate service.

**Choice**: Node 22 built-in `node:sqlite` (`DatabaseSync`) — embedded, synchronous API (matching the storage interface's sync signatures), zero external deps; on older Node without this module the constructor throws, the factory `getStorage()` catches it and **safely falls back to jsonl**, never failing startup.

**Schema** (`Tools/sqlite-schema.sql` for review; `createSchema()` idempotently builds it at runtime): the `memories` table splits metadata into columns and stores the raw record whole in `body(JSON)` for lossless restore:

| 列 | 含义 |
|---|---|
| `id` | stable memory ID (`rec.id` or a hash of `kind|ts|subject|text`); UPSERT dedupe, stable across migration |
| `ts` / `kind` / `tier` | timestamp / seven classes / three layers; indexed for batch queries |
| `origin` / `subject` | source grading (anti-pollution gate) / subject ownership (master / AI_self) |
| `emotion_tags` | emotion tags (explicit emotion + intensity coarse high/low-arousal) |
| `forget_weight` | forgetting weight (0~1, from intensity/recalled/tier, for phase-4 secondary ranking) |
| `archived` | archive / void flag (**mark-as-archived, never physical delete**) |
| `body` | raw JSON, keeps all historical fields, backward-compatible with JSONL records |

**Phase-2 capabilities**: transactions (`transaction()`, auto ROLLBACK on exception), batch queries (`query()` by kind/tier/origin/subject/weight/emotion/time-window + sort/limit, via column indexes), mark-as-archived (`markArchived()` / restore), `rewrite` whole-file replace (atomic in one transaction), UPSERT idempotent. `read()` keeps JSONL-identical `slice(-max)` semantics (last N, ascending).

**Migration** (`Tools/migrate-jsonl-to-sqlite.mjs`): `Memory/*.jsonl` + `core.jsonl` → SQLite, batch transactions, bad lines skipped; supports `--dry-run` / `--root` / `--db` / `--force`; re-running UPSERTs without doubling; after migration it verifies 'source count = written count = actual rows in table'; **does not delete JSONL** (JSONL stays the debug backend truth until you confirm the switch). To switch, just set `memory.storage.backend` to `sqlite`.

**Self-test**: `node Tools/test-storage-sqlite.mjs` (phase 2, 47 items). Phase 1 (30) and the industrial regression (34/34) stay green.
### 4.8 SQLite + LanceDB hybrid storage (phase 3)

> Incremental patch: phase 3 adds the `sqlite+lancedb` joint backend, **SQLite is the sole source-of-truth, LanceDB (or its built-in fallback) is only the retrieval index**. Main path and top-level modules unchanged; default still `backend=jsonl`, write path byte-compatible. Wording boundary: this is the engineering split of 'source-of-truth + retrieval index', not a theory tag, no consciousness claim.

**Two components**:

| 文件 | 职责 |
|---|---|
| `engine/storage/lancedb.mjs` | `LanceIndex` vector index layer: **stores only `{id, vector, tags}`**, no text. Dynamically loads `@lancedb/lancedb`: installed → real LanceDB (embedded, no daemon); **not installed → auto-degrades to the built-in lite index** (in-memory Map + JSON snapshot + brute-force cosine), fully functional, clone-and-run. Synchronous in-memory view (upsert/search) matches the sync contract; persistence `flush()` async best-effort. |
| `engine/storage/sqlite-lancedb.mjs` | `HybridStorage` joint backend: inherits `SQLiteStorage` (reusing truth capabilities) + composes `LanceIndex`. Implements all 20 method contracts. |

**Write order (hard constraint)**: `append/rewrite` → **write SQLite first**, sync the index after success; index failure **never rolls back the truth**, it only records the ID into a `vector_pending` table, repaired by `retryPending()` / `rebuildIndex()`. Repaired vectors **write back into the truth body** (otherwise full rebuild loses them). Void (`markArchived`) only flips the truth `archived` column, the index entry stays — default recall filters by `archived`, `includeArchived=true` fetches back, rebuild never loses vectors.

**Recall flow**: `recall(queryVec)` → index search candidate IDs + scores → **batch query SQLite for full records** (text always comes only from the source-of-truth) → returns `[{...memory, _score}]`; `recallIds()` returns candidates only for upper-layer re-ranking (phase 4). Supports tag filtering, minScore, oversample (still enough k after archived filtering).

**Rebuild & degrade**: `Tools/rebuild-lance-index.mjs` one-way read-only rebuild from SQLite (never writes the truth), supports `--dry-run` / `--retry-pending` / `--provider` (external module for vectors) / `--force`; when LanceDB is unavailable / write fails it auto-degrades to lite snapshot fallback, dirty kept for retry, the truth path completely unaffected.

**Config**: `memory.storage` adds a `lancedb` section (dir/driver=auto|lancedb|lite/dimension/metric/syncOnWrite/table) and a `hybrid` section (recallOversample/autoIndexOnAppend/failIndexSilently). Switch: `migrate-jsonl-to-sqlite.mjs` first, then `rebuild-lance-index.mjs`, then set `backend` to `sqlite+lancedb`.

**Self-test**: `node Tools/test-storage-lancedb.mjs` (phase 3, 58 items). Phases 1 (30), 2 (47), industrial regression (34/34) stay green.
### 4.9 Memory enhancement & main-path switch (phase 4)

> Incremental patch: three memory enhancements all **default off**; the main path accesses pluggable backends through the storage gateway but **defaults to jsonl**. Wording boundary unchanged: these are engineering retrieval/forgetting/cache mechanisms, not a theory tag, no consciousness claim.

**Main-path switch (single entry `engine/storage/gateway.mjs`)**: `memory.mjs` changes from directly importing `memory-store.mjs` to importing the gateway, which exports an API identical to mstore (20 methods + all layout constants).

- `backend=jsonl` (default, or environment-unsupported fallback): **all methods delegate to the original mstore byte-for-byte**, behavior identical to the sealed version.
- Non-jsonl: text/index/stats go through the factory backend (sqlite / sqlite+lancedb); **vector cache methods (appendVec/readVec/...) always go through mstore** — `vectors.bin` is a cross-backend shared derived cache, and each backend's appendVec return semantics differ (offset vs {ok}), so routing would be wrong.
- Adds `readFileRows()/fileHasRows()` for tools to read the current backend's records.
- **Known boundary**: low-frequency maintenance paths like `dedupe/retract/consolidate/editCore` still directly `fs.readFileSync` JSONL (writes already go through mstore.rewrite); after switching to sqlite these paths need matching migration tools. They are not on the main recall path, unchanged this phase to avoid a large refactor.

**Three enhancements** (`engine/memory-enhance.mjs`, pure functions / small classes, no file access, independently testable):

| 增强 | 机制 | 挂载点 | 开关 |
|---|---|---|---|
| cold/hot cache | `HotCache` evicts cold entries by heat (recall count × retention × freshness), capacity + TTL dual limits; a hit does not count as 'recalled' and does not reinforce | `recall/recallAsync` entry | `memory.enhance.hotCache.enabled` |
| secondary re-rank | stacks emotion/belief/persona/freshness four factors on top of semantic score, re-rank signal is 20%, semantics stay the main course | `recallAsync` after filtering, before truncation | `memory.enhance.rerank.enabled` + four weights |
| dynamic forgetting | stability S scaled by mind state: high arousal/attention amplifies, high load shrinks; neutral = 1, no change | `retention()` | `memory.enhance.dynamicForgetting.enabled` + maxAdjust |

**Mind-state injection**: `setMindState({arousal, load, attention})` is fed by the upper layer each round; uninjected = neutral. The enhancement module does not import affect/logic, avoiding circular deps; re-rank context is assembled by `memory.mjs` from `soul().identity.persona` + neutral emotion.

**Config**: a `memory.enhance` section (hotCache / rerank / dynamicForgetting, all `enabled=false` default); `soul.example.json` matches `soul.json`.

**Self-test**: `node Tools/test-memory-enhance.mjs` (phase 4, 31 items). Phases 1 (30), 2 (47), 3 (58), industrial regression (34/34) stay green.
### 4.10 Endogenous affect homeostasis (phase 5)

**Problem it solves**: the original `chemical.decay()` decays by real hours `dtHours`; in continuous conversation `dtHours≈0` so decay barely works, only propped by a hardcoded `*0.7` in `react()`; `moodStep` beta=0.22 is also a constant. **Without new input there is no endogenous change.** Phase 5 abstracts this evolution into an independent, configurable, switchable plugin.

**Implementation** (`engine/affect-dynamics.mjs`, pure functions, no file access, independently testable):

| 能力 | 机制 | 关键点 |
|---|---|---|
| endogenous decay | `decayStep()` decays exponentially by **logical steps** (not wall clock) | decayed mass **conserves back into the baseline**, so negative-emotion proportion genuinely falls and never rebounds |
| baseline regression | `padStep()` OU-style `x' = x + pull*(baseline - x) + breath*ε` | per-individual PAD baseline configurable (default `{p:0.05,a:-0.1,d:0.05}`, matching `reset()`) |
| no-input breathing | `breath` amplitude, reproducible via `makeRng(seed)` | no noise stacked on real stimuli; `breath=0` fully deterministic |
| persona modulation | `oceanMod` switch | high neuroticism N → negative emotion decays slower; high agreeableness A → anger falls faster |

**Hook points** (`engine/chemical.mjs`):

- `react()` end injects one dynamics frame when switched on (`stimLoad>=0.12` counts as a stimulus);
- adds `export tick(steps)` — **when there is no user input** the cruise/scheduled maintenance calls it to advance N endogenous steps; when off it returns `{enabled:false,steps:0}` and **zero writes**;
- adds `resetDynamicsCache()` for config hot-reload / tests; config via 60s cache, default `enabled=false`.

**Backward compatibility**: `soul.example.json` adds an `affect.dynamics` section, `enabled=false` default. When off, `react()` skips injection and `tick()` returns directly, byte-identical to the sealed version. Old repos without this section work by default.

**Wording boundary**: this project is a cognitive-process simulation; the above are **engineering rules** for how state changes over time, not a claim of subjective consciousness, and no third-party theory label is hardcoded — the self-built architecture comes first.

**Self-test**: `node Tools/test-affect-dynamics.mjs` (phase 5, 36 items). Phases 1-4 (30/47/58/31), industrial regression (34/34) stay green.
### 4.11 Salience scoring & conscious/unconscious split (phase 6)

**Two gaps**: `consciousness.broadcast()` already has salience competition + broadcast, but salience is hand-filled constants (0.3/0.55/0.9...) by callers; below-threshold content is **directly dropped**, with no 'background implicit processing' channel. Phase 6 adds unified scoring and the split.

**Implementation** (`engine/consciousness-salience.mjs`, pure function, no file access, default off):

| 因子 | 含义 | 数据来源（调用方填） |
|---|---|---|
| `affectDelta` | emotion fluctuation | current emotion intensity / PAD deviation from baseline |
| `beliefConflict` | belief conflict | `logic.judge()` needConfirm / contradiction degree |
| `memoryWeight` | memory association weight | associated memory strength |
| `personaMatch` | persona match | content fit with current persona focus |
| `freshness` | interaction freshness | `freshnessOf(at)` time decay |

Weights configurable (auto-normalized to sum 1), `base` floor score, `usePersonaMod` persona modulation (high neuroticism N → emotion fluctuation more salient; low agreeableness A → belief conflict more striking).

**Hook points** (`engine/consciousness.mjs`):

- `salienceConfig()` 60s-cache reads `soul.consciousness.salience`;
- `broadcast()` injects scoring when switched on — **only candidates carrying `factors` are recomputed**, old callers without factors keep their hand-filled salience (backward compatible);
- **low-score candidates (<threshold and >0) go to `w.background`, not `w.items`/`directive()`** — i.e. 'background implicit processing, not main conscious reasoning'; `backgroundDigest()` fetches back; `backgroundCap` limits capacity;
- adds `export salience()/backgroundDigest()/resetSalienceCache()`.

**Backward compatibility**: `soul.example.json` adds a `consciousness.salience` section, `enabled=false` default. When off, broadcast is byte-identical to the old version (low scores still dropped, no background writes).

**Wording boundary**: engineering rules for attention routing, no subjective-consciousness claim, no third-party theory tag — the self-built workspace architecture comes first.

**Self-test**: `node Tools/test-consciousness-salience.mjs` (phase 6, 43 items). Phases 1-5 (30/47/58/31/36), industrial regression (34/34) stay green.
### 4.12 Predictive processing & prediction-error loop (phase 7)

**Gap**: every round's emotion/intent/relation judgment is 'after-the-fact explanation'; the system never predicts what it will observe next, so it never knows 'reality differs from expectation'. Phase 7 adds the 'predict → compare → error → feedback scheduling' loop.

**Implementation** (`engine/predictive.mjs`, pure-function core + thin storage shell, default off):

| 环节 | 函数 | 说明 |
|---|---|---|
| prediction storage | `predictNext(obs,{pull,now,turn})` → `save()` / `load()` | training-free naive prediction: the other's emotion continues, intensity/PAD regresses toward neutral by pull; lands in `Memory/prediction.json` |
| error computation | `computeError(pred,obs,{params})` | four dimensions: other's emotion category (mismatch=1) / intensity diff, own valence/arousal diff (normalized 0~1); weighted sum 0~1; no prediction → `comparable=false`, total error 0 (no fake signal) |
| scheduling signal | `errorSignal(err,{params})` | error → `{affectDelta, beliefConflict, surprise}` two-path signal, `signalGain` amplifies; off / no prediction returns neutral 0 |
| history trace | `recordError(pred,err,{params})` | appends this round's error into prediction state `history` (`maxHistory` capped) for audit / later reads |

**Main-path hook** (`engine/soul.mjs`, two places, both try/catch silent-degrade):

- input side: `predictive.load()` takes the last prediction → uses this round's `au.other` + `expr` PAD as observation → `computeError()` + `errorSignal()` → signal as `boost:{affectDelta,beliefConflict}` injected into five-factor `attachFactors()`, **bigger error is more likely to break into conscious competition**;
- output side: `predictNext()` uses this round's final observation to make the next prediction → `recordError()` traces → `save()`; `out.predictive={error,signal}` for logs/eval observation.

**Boundary (strictly per iteration constraints)**: no local training — only read prediction state, compute error, produce signal, never update any model weights/persona params; no new top-level module, no main-pipeline order change; `soul.example.json` adds a top-level `predictive` section (`enabled=false`, four weights + signalGain + maxHistory + persist all configurable). When off: no prediction read, no error computed, no signal, zero writes, byte-identical to the sealed version.

**Wording boundary**: engineering rules of predict-compare-feedback, aligned with PP information flow but **no subjective-consciousness claim, no third-party theory tag** (self-built architecture first).

**Self-test**: `node Tools/test-predictive.mjs` (phase 7, 48 items). Phases 1-6 (30/47/58/31/36/43), industrial regression (34/34) stay green.
### 4.13 Triggered metacognitive self-representation (phase 8)

**Gap**: everything flowing in the stream is 'outward judgment' (the other's emotion, whether to confirm, the time), with no 'representation of one's own current state'. Phase 8 adds: introspect once under four conditions, generate a snapshot, and inject it into the stream as a self candidate.

**Implementation** (`engine/metacognition.mjs`, pure-function judgment + thin storage shell, default off; trigger signals passed in by the caller, no import of chemical/logic/memory to avoid coupling):

| 环节 | 函数 | 说明 |
|---|---|---|
| trigger judgment | `detectTriggers(signals,{params})` | four types: ① `padDeviation()` max absolute PAD-vs-baseline deviation per axis (single-axis surge triggers too), ≥ `padThreshold`; ② belief conflict/correction; ③ high-weight memory recall ≥ `memoryThreshold`; ④ session end (`sessionEnd`). `reflecting=true` directly blocks (anti-recursion) |
| snapshot generation | `buildSnapshot(triggers,ctx)` | produces `{kinds,padDev,emotion,content,fingerprint}`; content is neutral introspective text (e.g. '(self-reflection: emotion a bit up; just corrected a judgment)'), goes into the directive as background, not read aloud, no consciousness claim |
| isolation | `shouldReflect(state,snap,{params})` + `commit()` | cooldown double gate (`cooldownMs` wall clock + `cooldownTurns` turns, both must pass), dedupe (fingerprint compare within `dedupeWindow`), anti-recursion (single-point trigger + reflecting flag); commit writes lastAt/lastTurn/history |
| storage | `save()/load()/reset()` | lands in `Memory/meta.json`; `persist=false` runs memory-only |

**Main-path hook** (`engine/soul.mjs`, single point, try/catch silent-degrade): in the 4.5 consciousness section after PP computation, assemble four signals from this round's ready-made quantities → `detectTriggers` → if triggered `buildSnapshot` + `shouldReflect` → if allowed `commit/save` and `consciousness.push('self', content, salience, affect)` into the stream. `processCore()` adds an optional `sessionEnd=false` param for callers to mark session end, default no impact on existing calls. **Anti-recursion**: introspection is this single point; the pushed self candidate carries no factors and never re-enters this section.

**Backward compatibility**: `soul.example.json` adds a top-level `metacognition` section (`enabled=false`, cooldownMs/cooldownTurns/padThreshold/memoryThreshold/maxHistory/dedupeWindow/persist all configurable). When off the whole section is skipped: zero state reads/writes, zero stream writes, byte-identical to the sealed version.

**Wording boundary**: engineering rules of meta-representation, aligned with HOT information flow but **no subjective-consciousness claim, no third-party theory tag** (self-built architecture first); the snapshot is a descriptive label of one's own state, not 'the birth of self-consciousness'.

**Self-test**: `node Tools/test-metacognition.mjs` (phase 8, 61 items). Phases 1-7 (30/47/58/31/36/43/48), industrial regression (34/34) stay green.
### 4.14 Belief conflict adjudication & persona baseline calibration (phase 9)

**Gap**: the belief layer (`belief.mjs`) only turns disagreement into uncertainty — it detects conflict but has no 'whom to believe' adjudication; the persona layer (`progress.mjs` DRIFT guardrails) only has 'anti-overshoot + pull-back', with baseline frozen at factory forever, missing a 'positive calibration' that converges long-term stable preferences into a new baseline.

**Belief conflict adjudication** (`engine/belief-conflict.mjs`, pure function + thin storage, default off):

- `conflictOf(prev, next)`: conflict metric `b1·d2 + d1·b2` (mutual exclusivity 0~1).
- `adjudicate({prev, next, meta})`: no substantive conflict → consensus fusion (fuse); with conflict → adjudicate by three quantities — old belief uncertainty, new evidence source trust, old belief independent confirmation count — producing `accept-new` / `retain-old` / `suspend` / `revise` four dispositions.
- `recordConflict()`: conflict log lands in `Logic/conflicts.jsonl` (auditable); `persist=false` no disk.

**Persona baseline calibration** (`engine/persona-calibration.mjs`, pure function, default off):

- `directionOf(driftLog)`: extract each knob's stable net drift direction from the last `window` rounds' drift log (only model-justified `applied`, excluding the pull-back `regressed`).
- `calibrateBaseline()`: when a stable direction reaches the bar (`minRounds`/`minNet`), baseline micro-adjusts toward it by `baselineStep`; step anneals with rounds for long-term convergence.
- Guardrails still hold: baseline's range relative to the factory baseline `factoryBaseline` is constrained by `baselineCap`; factory baseline separately frozen, always returnable to factory.

**Wiring**: `progress.mjs → applyDriftPlan` calls `calibrateBaseline` after the pull-back, updating `_drift.baseline` to the calibrated baseline and freezing `_drift.factoryBaseline`. When off, baseline returns as-is and no factoryBaseline is written, byte-identical to the sealed version.

**Self-test**: `node Tools/test-belief-conflict.mjs` (phase 9, 45 items), `node Tools/test-persona-calibration.mjs` (phase 9, 51 items). Phases 1-8 (30/47/58/31/36/43/48/61), industrial regression (34/34) stay green.
### 4.15 Safety hardening & output consistency (phase 10)

Phase 10 closes two lines — safety and output purification — all incremental, default off, backward compatible:

**1) HALT staged shutdown** (`gate.mjs`)

- HALT file upgrades from plain text timestamp to JSON state `{at, reason, level}`; `level=full` (default) stops all side-effect actions, `soft` read-only mode — read-only actions allowed, write/danger/private/shutdown all blocked (`readonlyish` judgment).
- `halt(reason, {level})` / `haltInfo()` / `isHalted()`; legacy plain-text HALT files read as full, backward compatible; `status()` exposes `halt` details.

**2) Async permission check** (`gate.mjs`)

- `checkAsync(action, opts)`: uses `fs.promises` to async-pre-read policy/permits into the cache then runs the synchronous judgment, result identical to `check()` (HALT still checked in real time, safety never regresses).
- `enableAsyncAudit()` / `flushAudit()` / `auditPending()`: audit writes default synchronous (same as before); when enabled, they queue in memory and flush in batches, moving disk IO off the critical path; default off byte-identical.

**3) Memory tamper detection** (`memory-integrity.mjs`)

- Chained hash fingerprints (`chainHash`) over `Memory/*.jsonl`; `commit` records a 'known good' baseline to `Gate/memory-integrity.json`, `verify`/`verifyAll` recompute and compare to detect post-baseline external changes; `report` summarizes anomalies.
- Honest positioning: an integrity detector, not a cryptographic defense; default off, no auto commit/verify, zero writes.

**4) Output consistency check** (`output-consistency.mjs`, hooked on `soul.mjs` output side)

- Rule-based scoring (no model call) of the final outgoing text: persona 'never say' list hits, belief red-line hits, suspected negation of a remembered core fact (`negationMatch` conservative matching).
- Result attached to `out.consistency` (`{score, conflicts, verdict}`) for observation; default off, `check` returns skipped, never auto-rewrites `finalText`.

**Self-test**: `node Tools/test-memory-integrity.mjs` (phase 10, 33 items), `node Tools/test-output-consistency.mjs` (phase 10, 37 items). Phases 1-9 (30/47/58/31/36/43/48/61/45+51), industrial regression (34/34) stay green.

---
## 5. Personality, Self & Progress

- **Personality drift**: `progress.mjs → personaDrift` fine-tunes personality from real evidence, constrained by **four guardrails** (baseline retention / step cap / total cap / radius cap).
- **Self / consciousness / affect**: self-narrative goes into P2; `affect` has a short-reply fast path (threshold-gated).
- **Self-improvement three-level permission**: what it can change on its own, what needs owner confirmation, what is locked.
- **Four precise hands** (when the owner allows code edits): scoped changes, per-review, rollback, full audit trail.

### 5.1 Emotion positioning: rendering layer only

> This round's decision: emotion only affects expression and presentation, **not fact judgment or memory decisions**.

- **Not in decisions**: `logic.judge()` (right/wrong) and `logic.filter()` (output purification) receive no emotion params; belief confidence, conflict adjudication, memory recall ranking all read no emotion.
- **Only rendering / recording**: `chemical.expression()` decides tone and wording, `pet.motionForEmotion()` decides the pet action, `rememberEpisode` keeps `mood/emotion` as memory tags, output-side emotion tags are display-only.
- **Emotion hooks are all in default-off enhancement modules**: salience scoring, recall re-rank, dynamic forgetting, prediction-error signal. This iteration keeps them off.
- **Legacy hook**: memory records still carry `mood/emotion`; under `memory.semanticRecall=false` (template default) they don't participate in recall ranking. **Before enabling `rerank` you must first do 'emotion-factor isolation'** to ensure emotion only affects expression preference, never factual memory recall or ownership.

---

## 6. Task layer & ReAct

- **`task.mjs`**: `looksLikeTask` rules + local planning; ≤4 steps; **fetch real data before generating**.
- **`react.mjs`** (orchestrator): explicit **finite-state machine** `INIT → LLM_THINKING → PARSING → EXECUTING → OBSERVING → FINALIZE / ABORT`; termination handled centrally (steps / timeout / model error / empty output / **duplicate hard gate**); `FINALIZE` guarantees non-empty fallback. **Zero imports within the project** (dependency injection), independently testable.
- **Action protocol & safe execution**: `classify → gate.check → safety → run`; side-effect actions go through the idempotency pool.
- **Output purification** (`reply.mjs` / `msg.mjs`): strip assistant tone, short Q&A short answers, anti-repeat, correction fallback; `finish()` residual-sentence gate prevents half-sentence truncation.

---

## 7. Operational safety

- **Two locks**:
  1. **Authorization lock** (`license.mode`): decides who can run. The private build has `enforce` (default, refuse to start unauthorized) / `warn` / `off`; core chat / memory / speech **do not import** the authorization module, removing it never breaks the core. *The open-source build has removed deploy authorization: `license.mjs` is an always-`off` open stub (no check, no encryption, no core-file lock); clone and run without a key.*
  2. **Safety whitelist** (`safety.mjs` + `Gate/safety.json`): deny > allow > built-in hard-deny; unmatched → **ask the owner**, auto-write on approval. Granularity to the command verb (approving `shutdown /s` ≠ approving reboot); path approvals record the **parent directory**; microphone / camera independent of the whitelist.
- **Three iron rules** (all from real pitfalls):
  1. Shell prefixes are just disguise — `test:` / `exec:cmd:` wrap a full command line; `action.classify()` first `unwrapShell()`, then the real command passes the gate fully.
  2. Dangerous actions only accept **the owner's own** approval — `safety.reply(text, who)` only trusts `who==='master'`.
  3. The runtime (muted) state **never persists** — while muted, `policy()` returns a copy, `save()` uses the on-disk real config.
- **Friend / group isolation**: `action.execute` rejects non-owners (open / read / screenshot / input / execute all rejected); friend conversations skip memory recall, never write core / long-term memory, never enter the stream; speech / singing / covers owner-only; **proactive messages only to the owner**; owner first (non-owners yield, ≤120 seconds).
- **Master HALT**: `Gate/HALT` immediately stops all collection and output.


---

## 8. Voice (optional)

> This section describes capabilities that already exist in code, not an out-of-the-box default. F5 / RVC model weights are not in the repo; the deployer must obtain them and place them in the configured `Models/voices/` directory. The repo provides no download links or weights. When models are absent it auto-falls-back to system speech (SAPI); without the speech plugin it replies in text only. `soul.example.json` leaves `speech.defaultVoice` empty and `strict: false`. `voicepack` in code is a neutral placeholder voice/directory name, not tied to any third-party character.

- **Main path**: text → `voicemode` (emotion / PAD / segment tags) → `plugins/speech.mjs` → **F5-TTS zero-shot cloning** (reference audio + text) → RVC timbre conversion. On failure, `speech.strict` decides: default `false` auto-falls-back to system speech; `true` no fallback, QQ returns a failure note.
- **Emotion → prosody (three layers)**: (1) PAD dynamic speed 0.85–1.10; (2) discrete emotion coefficients (joy≈1.06 / sad≈0.92); (3) reference audio switched by emotion (joy / sad / angry / calm) — F5 timbre is fully determined by reference audio. Pitch shift default off (keeps timbre).
- **Segment emotion & single delivery**: parses `[sad]` / `[happy]` / `[angry]` segments, synthesizes per segment, joins RIFF in Node (no ffmpeg).
- **Singing & covers**: `sing.py` (SAPI note-by-note → RVC timbre); `cover.py` (demucs separates accompaniment / vocals → RVC → remix). Owner-only, one task at a time.

---

## 9. Industrial-grade engineering

Most agent projects stop at 'it runs'. This project did an extra round of industrial refactoring and real-device destructive testing: the former turned 'scripts that run' into 'observable, defensible, recoverable' systems; the latter caught a real safety bypass on a fully-green 27/27 unit-test paper and fixed it on the spot (see §9.2).

### 9.1 Seven industrial standards

| 标准 | 模块 | 关键实现 |
|---|---|---|
| **Fail-Fast config validation** | `validate.mjs` + `soul.mjs serve()` | `bootValidate()` startup gate; BOM / missing `service.token` (≥8) / missing `service.port` / missing `llm.model` → `FatalConfigError` + red report + `process.exit(1)`; replaces silent fallback |
| **ReAct finite-state machine** | `react.mjs` | explicit state machine; termination centralized; **duplicate hard gate** (whole-round action repeat → `abort('duplicate')`); FINALIZE non-empty fallback |
| **Prompt injection defense** | `react.mjs` `neutralizeInjectedActions` | neutralized at Observation entry; forged `⟦action:⟧` triggers replaced with `⟦〔blocked forged instruction〕⟧`, never entering the transcript |
| **Physical circuit breaker + idempotency** | `action.mjs` + `idempotency.mjs` | physical steps >3 (from step 4) → `pending` and asks the owner via bot, never auto-releases; side-effect actions keyed by `action_id = SHA1(traceId / who / cmd)` into an LRU pool (cap 50), retries hit the cache, never executed twice |
| **Memory anti-pollution / evolution lock** | `memory.mjs` + `evolution.mjs` + `brain.mjs` | core memory only accepts `origin==='master'`; offline grace: `<7d` freezes persona, `≥7d` micro-mode only |
| **File lock / idle compaction** | `flock.mjs` + `maintenance.mjs` | cross-process file lock + Promise mutex serializing all `*.jsonl` IO; idle tick compacts the day's logs into long-term layers |
| **Model-agnostic + token budget + audit** | `llm.mjs` + `modelctx.mjs` | adapter pattern (Ollama native / OpenAI-compatible / cloud); pre-trims history by 'window − output − margin' before small models; lenient regex for weak models |
| **Observability (TraceID)** | `obs.mjs` + `soul` / `store` / `action` / `react` | structured JSON logs (timestamp / level / traceId / module / message / metadata); one request one `traceId` through retrieval → model → action; `mask()` redacts keys and long numbers |
### 9.2 Real-device destructive testing

Four tests ran against the live service (not mocks):

| 编号 | 测试 | 结果 | 是否崩溃 |
|---|---|---|---|
| 1 | BOM-broken config / Fail-Fast | **通过** — red error + Exit 1 + HTTP not started | 否 |
| 2 | kill process / dead-lock recovery | **通过** — no hang; stale lock taken over in 98ms | 否 |
| 3 | 5 concurrent requests / TraceID cross-talk | **通过** — 5 chains, zero cross-contamination | 否 |
| 4 | physical circuit-breaker boundary | **失败 → 已修复** — safety line bypassable | 否（逻辑层） |

**Test 4 caught a real bypass.** The original physical-chain counter reset on any non-physical action (`web:search`, `read:file`), so the model could loop `click → search → click → ...` forever without ever tripping the 3-step breaker. The unit test's scenario 3 only tested **consecutive** physical commands, so **27/27 green didn't find it**. Fix: the counter **accumulates per round** (not reset by search), **records before execution**, and only resets after explicit owner authorization; plus a regression guard. After the fix 28/28.

**The judgment this established**: *'27/27 green' does not mean safe.* Two P1 leftovers remained at the time (cross-round budget reset, mtime-based lock staleness), later closed with a 300-second sliding window and pid-liveness checks respectively.

### 9.3 Test discipline (sealed baseline)

`
node Tools/test-industrial.mjs           → 34 / 34 通过
node Tools/selftest.mjs                  → 726 通过 / 0 失败
node engine/flock.mjs                    → 7 / 7
node Tools/qa-destructive/p1-attack.mjs  → 18 / 18 攻击被拦截
`

> The above are the seal-day baseline numbers; re-run after environment changes; destructive-test scripts are in `Tools/qa-destructive/`.


---

## 10. What is open-sourced

**Open-sourced (the engine):**

- `engine/` — all ~90 modules described above.
- `plugins/` — sense plugin interface and reference plugins.
- `Tools/` — test suites, maintenance and QA scripts (no credential-bearing artifacts).
- `Persona/` — persona structure and example personas (no private data).
- Design and ops docs.

**Not in the open-source release (kept private by design):**

- `Memory/` — the owner's real memory, conversations, `people.json`, `self.json`, `stream.jsonl`.
- `Gate/` — authorization, API keys, encrypted QQ credentials, vault, audit logs.
- `Models/` — downloaded model weights (re-obtain on a new machine).
- Desktop-pet art assets / sticker packs / voice-clone reference audio.
- Any `*.bak`, snapshots or rollback points.

**Why split this way**: the engine is general and reusable; memory and credentials are personal. Fork the engine, point it at an empty `Memory/`, drop in your own `Gate/` materials, and it is a fresh instance.

### Quick start

    # requires Node.js 22+
    node engine/soul.mjs          # starts :3099; fully local without a cloud key
    # optional: run Ollama locally, use bge-m3 for vectors + a chat model as dual-core fallback
    # open http://127.0.0.1:3099/status in the browser

Runs without a cloud key — fully offline on local models.

---

## 11. Known limitations

- **Physical-action budget is memory-only** (by design, reset on restart: persisting it would create a 'delete the budget file to bypass' hole). Cross-restart continuity needs HMAC-signed state + fail-closed checks.
- **Lock staleness** uses pid-liveness + heartbeat; a reused pid may misjudge as alive (prefer to skip a compaction over deleting a live lock).
- **`LOCK_TIMEOUT` default 5 seconds** — callers must retry on their own.
- **QQ / messaging** depends on mounting the official desktop client (OneBot bridge), in a platform ToS gray area, **not** suitable as the main pitch. The solid points are architecture, the privacy model, emotion/memory design, and safety engineering.
- Destructive testing caught and fixed one real circuit-breaker bypass; what can be said is 'hardened by testing', not 'won't break'.

---

## 12. License

MIT — see `LICENSE`. `Memory/`, `Gate/`, `Models/` are excluded from the repo via `.gitignore`.

---

*This document only describes the Soul engine's architecture and engineering implementation; it contains no personal data, credentials, or private conversation content.*


## 13. Regression baseline (Golden / config Schema)

- `Tools/golden/pure.json`: fixed-input → output snapshots of pure functions (logic.filter / reply.* / action.* / memory.subjectStatement), compared by `node Tools/test-golden-pure.mjs`; changing a function must sync with `--update`.
- `Tools/golden/process.json`: `soul.process()` full-chain snapshot, model calls via `opts.inject` (affectUnderstand / chatSafe / chatDeep / askBrain / taskRun) with fixed returns; without injection the default path behaves as before.
- `soul.schema.json`: covers all config sections of `soul.example.json` — fields / types / enums / defaults, and declares contradictions like 'sqlite+lancedb but semantic recall off' in `_contradictions`; `bootValidate()` does type / enum / contradiction self-checks when the file exists (warn non-blocking, error exits), keeps old behavior without the file.

---

## 14. Switch decisions

The defaults of 9 enhancement modules and the burst rhythm layer match `soul.example.json` ('beliefConflict' / 'outputConsistency' default on, 'burst' default off). 'Default off' is not missing capability — it means **behavior defaults byte-identical to the sealed version**: off = zero intervention, turn on only after confirming the prerequisite.

| 模块 / 开关 | 默认 | 理由 |
|---|---|---|
| affectDynamics | off | endogenous emotion evolution changes the no-input emotion curve; not default-disturbed |
| consciousnessSalience | off | salience recompute rewrites candidate entry into main consciousness; default off keeps old hand-filled salience |
| predictive | off | prediction-error loop writes `Memory/prediction.json` and competes via signal; new data surface |
| metacognition | off | triggered introspection injects self-state into the stream; may change speaking orientation |
| beliefConflict | **on** | fixes the real defect 'conflict only blurs into uncertainty' |
| personaCalibration | off | baseline positive drift changes the grown baseline; long-term persona convergence needs explicit authorization |
| memoryEnhance (3 sub-switches) | off | hotCache / rerank / dynamicForgetting change recall and forgetting; default off keeps retrieval byte-identical |
| memoryIntegrity | off | integrity fingerprints write `Gate/memory-integrity.json` and verify at startup; ops-safety action |
| outputConsistency | **on** | rule-based consistency scoring of outgoing text; false positives only warn, never rewrite |
| burst | off | multi-message short bursts raise QQ risk-control sensitivity; default off keeps one-reply-one-message |

*This table only records defaults and enable prerequisites; the switch combination matrix is regressed by `node Tools/test-switch-matrix.mjs` (baseline / recommended / full).*
