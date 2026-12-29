(async () => {
PLAYLIB
  await w(1500);
  const bolts = [['Force Bolt I'], ['Flame Bolt I'], ['Lightning Bolt I'], ['Frost Bolt I']];
  for (let i = 0; i < 4; i++) {
    const m = (await monsters('Golem'))[0];
    if (!m) break;
    mark('target ' + m.name + ' ' + m.dist.toFixed(0) + 'm');
    await fight(m.guid, bolts[i]);
    await w(900);
  }
  const me = (await A.observe()).me;
  mark('level ' + me.level + ' hp ' + me.health.cur);
  const r = await A.use('Central Courtyard');
  mark('portal ' + String(r.message).slice(0, 120));
  await w(9000);
  mark('end');
  return marks.join('\n');
})()
