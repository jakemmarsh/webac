// The long-form video (≈ 2.5 min, 16:9, chapters): what it is, how to start, then one character's
// real play at three levels (Jake, 2026-12-29: the first cut's staged B-roll was "kinda boring").
// Takes (docs/promo-video.md, "Real-play takes"): prodload (playwebac.com cold load + world list),
// login (sign in → character creation → first steps), academy2 / academy3 (level 1-2, the Training
// Academy), jungle / jungle2 (level 55, tusker island), glacier2 (level 275, the glacier),
// sitepages (the eras page). The play takes are a plain player account: real vitals, no crop.
const card = (kicker, text, sub) => ({ style: 'card', kicker, text, sub });
const low = (text, sub) => ({ text, sub, at: 'bottom', style: 'plain' });
export default {
  width: 1920, height: 1080,
  // Celtic Impulse ends at ~150 s; the cut is a little shorter, so its ending lands on the outro.
  music: { file: 'music/Celtic Impulse.mp3', from: 1, gain: -6, fadeOut: 2.5 },
  events: {
    'login.mp4': [['buttonpress-0', 141.1, 0], ['enterportal-0', 142.2], ['exitportal-0', 148.1]],
    'academy2.mp4': [['enterportal-0', 38.2]],
    'academy3.mp4': [['launch-0', 2.1], ['launch-0', 6.0], ['launch-0', 11.6], ['launch-0', 14.3]],
    'jungle.mp4': [['launch-0', 4.1], ['launch-0', 7.9]],
    'jungle2.mp4': [['launch-0', 2.4], ['launch-0', 3.4], ['launch-0', 12.0], ['launch-0', 18.4], ['launch-0', 22.0],
      ['launch-0', 26.0], ['launch-0', 48.4]],
    // The cast results logged by tools/video/shoot/endgame.js while the take recorded.
    'glacier2.mp4': [['launch-0', 6.2], ['launch-0', 10.8], ['launch-0', 14.2], ['launch-0', 17.9], ['launch-0', 27.4],
      ['launch-0', 31.0], ['launch-0', 55.5], ['launch-0', 61.7], ['launch-0', 78.3], ['launch-0', 85.1],
      ['launch-0', 90.2], ['launch-0', 96.8]],
  },
  clips: [
    // Hook: the best moments of the play that follows
    { chapter: "Asheron's Call in a browser tab", take: 'glacier2.mp4', from: 59.6, to: 63.1, vo: 'long-00', voAt: 0.2,
      caption: { text: "Asheron's Call shut down in *2017*" } },
    { take: 'jungle2.mp4', from: 17.6, to: 21.1, caption: { text: "Here it is in *a browser tab*" } },
    { take: 'glacier2.mp4', from: 0.5, to: 3.5, vo: 'long-02', voAt: 0.1, caption: { text: 'No download · no install · no patcher' } },
    { take: 'academy3.mp4', from: 5, to: 7.5, caption: { text: 'Mac · Windows · Linux · *Chromebook*' } },
    // 1. Open the site
    { chapter: 'Open playwebac.com', take: 'prodload.mp4', from: 1.3, to: 4.3, vo: 'long-04', caption: card('Step 1', 'Open playwebac.com', 'Any modern browser') },
    { take: 'prodload.mp4', from: 2.3, to: 8.3, speed: 1.5, vo: 'long-05', voAt: 2.4, caption: low('It loads in *seconds*', 'The game streams in as you play') },
    { take: 'prodload.mp4', from: 18, to: 28, speed: 1.25, vo: 'long-06', voAt: 2.8, caption: low('Pick a world', 'Live community servers, with player counts') },
    // 2. Character
    { chapter: 'Make a character', take: 'login.mp4', from: 19, to: 21.5, vo: 'long-07', caption: card('Step 2', 'Make a character', 'Most worlds create your account the first time you log in') },
    { take: 'login.mp4', from: 27, to: 45, speed: 2, vo: 'long-08', voAt: 0.4, caption: low('All 13 heritages', "The original character creator, from the game's own data") },
    { take: 'login.mp4', from: 57, to: 65, speed: 2, vo: 'long-09', voAt: 0.2, caption: low('Professions, skills, appearance, town') },
    { take: 'login.mp4', from: 141, to: 150.6, speed: 1.5, vo: 'long-10', voAt: 1.0, caption: low('Then step through the portal') },
    // 3. Level 1: the Training Academy
    { chapter: 'Level 1: the Training Academy', take: 'academy2.mp4', from: 6, to: 9.5, vo: 'long-11',
      caption: card('Level 1', 'The Training Academy', 'Where every new character starts') },
    { take: 'academy3.mp4', from: 0.8, to: 9.3, vo: 'long-12', voAt: 0.8, caption: low('Your first spells') },
    { take: 'academy3.mp4', from: 10.5, to: 16, caption: low('Your first fights') },
    { take: 'academy2.mp4', from: 34, to: 39.5, caption: low('Your first quest, and level 2') },
    // 4. Level 55: tusker island
    { chapter: 'Level 55: the jungle', take: 'jungle2.mp4', from: 0, to: 3, vo: 'long-13',
      caption: card('Level 55', 'Tusker island', 'Mid-game: the monsters come in packs') },
    { take: 'jungle.mp4', from: 3.5, to: 11, vo: 'long-14', voAt: 2.6, caption: low('Mobbed', 'Tuskers and jungle reavers') },
    { take: 'jungle2.mp4', from: 17.5, to: 26.5, caption: low('Fire and lightning', 'The server runs the real rules') },
    { take: 'jungle2.mp4', from: 48, to: 52 },
    // 5. Level 275: the glacier
    { chapter: 'Level 275: endgame', take: 'glacier2.mp4', from: 0.5, to: 3.5, vo: 'long-15',
      caption: card('Level 275', 'Endgame', 'The same character, a lot later') },
    { take: 'glacier2.mp4', from: 3.5, to: 11.5, caption: low('Level 8 spells') },
    { take: 'glacier2.mp4', from: 55, to: 65, vo: 'long-16', voAt: 0.3, caption: low('Rings, storms and blasts') },
    { take: 'glacier2.mp4', from: 77.5, to: 87.5, caption: low('20 health left', 'Heal, or die') },
    { take: 'glacier2.mp4', from: 94.5, to: 98.5 },
    // 6. Eras
    { chapter: 'Pick your era', take: 'prodload.mp4', from: 28, to: 30.5, vo: 'long-17', caption: card('Step 3', 'Pick your era', 'End of retail (2017) · Dark Majesty · AC1999') },
    { take: 'sitepages.mp4', from: 3, to: 10, vo: 'long-18', voAt: 0.2, caption: low('Every era has its own servers', 'playwebac.com/eras') },
    // Outro
    { chapter: 'Play now', take: 'glacier2.mp4', from: 22, to: 30, vo: 'long-19', voAt: 0.8, caption: card('Free · no install', 'playwebac.com', 'Mac · Windows · Linux · Chromebook') },
  ],
};
