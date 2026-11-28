export async function run(ctx, args) {
  const logPath = 'logs/daily_curiosity.jsonl';
  const entry = {
    timestamp: ctx.now(),
    curiosity: args.curiosity || [],
    learned: args.learned || [],
    tools: args.tools || []
  };
  if (args._dry) {
    return { ok: true };
  }
  await ctx.appendJSONL(logPath, entry);
  return entry;
}