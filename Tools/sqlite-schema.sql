-- Tools/sqlite-schema.sql —— 阶段2 SQLite 真值源表结构（与 engine/storage/sqlite.mjs 的 createSchema 一致）。
-- 用途：人工审阅 / 离线建库 / 迁移前检查。运行时建表由后端 createSchema() 幂等执行，不需要手动跑本文件。
--
-- 设计原则：元数据拆列（可查询、可标记作废、可批量过滤），原始记录整条存 body(JSON) 无损还原。
-- 记忆 ID 稳定（rec.id 或 kind|ts|subject|text 的哈希），跨迁移不产生重复。

CREATE TABLE IF NOT EXISTS memories (
  id            TEXT PRIMARY KEY,        -- 记忆ID：稳定哈希，UPSERT 去重
  kind          TEXT,                    -- 七类：social/episodic/semantic/emotional/behavioral/motivational/self
  tier          TEXT,                    -- 三层：short/long/core
  ts            INTEGER NOT NULL,        -- 时间戳（毫秒）
  origin        TEXT,                    -- 来源分级：master/learned/inferred/unknown...（防污染闸门用）
  subject       TEXT,                    -- 主体：master/AI_self（归属声明用）
  emotion_tags  TEXT,                    -- 情绪标签（逗号分隔；intensity 粗分 + 显式 emotion）
  forget_weight REAL,                    -- 遗忘权重（0~1，由 intensity/recalled/tier 折算，供二次排序）
  archived      INTEGER NOT NULL DEFAULT 0, -- 归档/作废标记（1=作废，不物理删除）
  body          TEXT NOT NULL            -- 原始记录 JSON，无损保留所有历史字段
);

CREATE INDEX IF NOT EXISTS idx_mem_kind_ts ON memories(kind, ts);
CREATE INDEX IF NOT EXISTS idx_mem_tier ON memories(tier);
CREATE INDEX IF NOT EXISTS idx_mem_origin ON memories(origin);
CREATE INDEX IF NOT EXISTS idx_mem_archived ON memories(archived);

CREATE TABLE IF NOT EXISTS memory_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
-- memory_meta 存：index（统计索引快照）、search_index（阶段2占位，阶段3由 LanceDB 接管）。
