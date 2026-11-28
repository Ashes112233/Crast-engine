export async function run(ctx, args) {
  const { root, readJSON, writeJSON, appendJSONL, log, now } = ctx;
  const notesPath = 'notes/game-curiosity.jsonl';

  if (args._dry) {
    return { ok: true };
  }

  const note = {
    timestamp: now(),
    content: `最近学到的游戏相关知识：游戏加加支持移动端控制，Playhop 提供无需下载的浏览器游戏。算盘被认为是最早的计算机之一。`,
    tags: ['游戏', '历史', '科技']
  };

  await appendJSONL(notesPath, note);
  log(`记录了游戏相关好奇心笔记到 ${notesPath}`);
  return note;
}