export async function run(ctx, args) {
  const games = [
    { name: 'cosmic_tic_tac_toe', type: 'classic' },
    { name: 'stellar_solitaire', type: 'classic' },
    { name: 'galactic_chess', type: 'classic' },
    { name: 'cryzen.io', type: 'action' },
    { name: 'basketball_stars', type: 'sports' },
    { name: 'talking_tom_gold_run', type: 'adventure' }
  ];

  if (args._dry) return { ok: true };

  for (const game of games) {
    const path = `${game.type}/${game.name}.json`;
    await ctx.writeJSON(path, { name: game.name, type: game.type });
  }

  return { ok: true };
}