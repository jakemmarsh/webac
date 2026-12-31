/**
 * BUG.gdl-trade-own-accept — our own Accept / Decline in a secure trade shows at once.
 *
 * Retail sets it on the press: gmSecureTradeUI::AcceptTheTrade @ 004c9a10 / DeclineTheTrade @ 004c9a90 set the
 * button to 6 / 1, ClientTradeSystem::AcceptTrade @ 0056d9f0 / DeclineTrade @ 0056da10 write Trade::_accepted.
 * ACE also echoes our own AcceptTrade; the GDL family sends 0x0202 / 0x0203 to the partner only
 * (TradeManager.cpp AcceptTrade, DeclineTrade), so waiting for the echo left the button unpressed there and a
 * second press sent another accept instead of withdrawing.
 */
import { describe, it, expect } from 'vitest';
import { mountGameUI } from './_harness/gameui.js';

describe('BUG.gdl-trade-own-accept', () => {
  it('an accept, then a decline, change only our own flag, before and without a server answer', async () => {
    const H = await mountGameUI();
    try {
      const sent: string[] = [];
      // What the callback finds when the request goes out: AcceptTrade packs the trade as it stood.
      H.ui.setTradeCallbacks({
        onAcceptTrade: () => sent.push(`accept:${H.ui.getTradeData().yourItems.length}`),
        onDeclineTrade: () => sent.push('decline'),
      });
      H.ui.setTradeData({ ...H.ui.getTradeData(), yourItems: [{ guid: 0x80000001, name: 'Arrow', value: 1 }], theirReady: true });
      H.ui.pressTrade('accept');
      expect(H.ui.getTradeData()).toMatchObject({ yourReady: true, theirReady: true });
      H.ui.pressTrade('decline');
      expect(H.ui.getTradeData()).toMatchObject({ yourReady: false, theirReady: true });
      expect(sent).toEqual(['accept:1', 'decline']);
    } finally { H.teardown(); }
  });
});
