/**
 * What AcceptTrade sends: the client's Trade object (Trade::Pack @ 005b9ff0),
 * read from the trade window's data.
 */
import type { AcceptTradeFields } from '@ac/network';

/** Trade::Register @ 005b9ef0's status for an open trade. */
export const TRADE_STATUS_OPEN = 2;

export interface TradeWindowState {
  partnerGuid: number;
  initiatorGuid: number;
  tradeStamp: number;
  tradeStatus: number;
  theirReady: boolean;
  yourItems: ReadonlyArray<{ guid: number }>;
  theirItems: ReadonlyArray<{ guid: number }>;
}

export function acceptTradeFields(trade: TradeWindowState, selfGuid: number): AcceptTradeFields {
  return {
    partnerGuid: trade.partnerGuid,
    tradeStamp: trade.tradeStamp,
    tradeStatus: trade.tradeStatus,
    // ClientTradeSystem::Handle_Trade__Recv_RegisterTrade @ 0056e050 keeps only "was it me".
    selfInitiated: selfGuid !== 0 && trade.initiatorGuid >>> 0 === selfGuid >>> 0,
    partnerAccepted: trade.theirReady,
    selfItems: trade.yourItems.map((i) => i.guid),
    partnerItems: trade.theirItems.map((i) => i.guid),
  };
}
