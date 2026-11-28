export async function run(ctx, args) {
  const { readJSON, writeJSON, appendJSONL, log, now } = ctx;
  const notesDir = 'notes';
  const today = now().toISOString().split('T')[0];

  if (args._dry) {
    log('Dry run: No notes will be saved');
    return { ok: true };
  }

  const { topic, content } = args;
  const note = { topic, content, timestamp: now() };

  await appendJSONL(`${notesDir}/${today}.jsonl`, note);
  log(`Saved note on ${topic}`);

  return { ok: true };
}