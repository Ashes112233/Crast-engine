export async function run(ctx, args) {
  const { root, readJSON, writeJSON, appendJSONL, log, now } = ctx;
  const logFile = 'data/daily_curiosity_log.jsonl';
  const newEntry = {
    timestamp: now(),
    content: args.content || '无具体内容',
    tags: args.tags || []
  };

  if (args._dry) {
    log('dry run: no changes made');
    return { ok: true };
  }

  try {
    await appendJSONL(logFile, newEntry);
    log('成功添加新好奇心记录');
    return { ok: true };
  } catch (err) {
    log(`写入失败: ${err.message}`);
    return { ok: false, error: err.message };
  }
}