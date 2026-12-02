import test from 'node:test';
import assert from 'node:assert/strict';
const api=await import('../src/position-valuation.mjs').catch(e=>{if(e.code==='ERR_MODULE_NOT_FOUND')return {};throw e;});
const AT=Date.parse('2026-11-17T18:31:00.000Z');
const intent={id:'journal-id',state:'FILLED',createdAt:'2026-11-17T18:20:00.000Z',dispatchStartedAt:'2026-11-17T18:28:22.213Z',updatedAt:'2026-11-17T18:31:00.000Z',
 clientOrderId:'tri-exact-review',brokerOrderId:'broker-fill',filledQty:2,filledAveragePrice:'45.849500',payload:{order:{symbol:'HPE',side:'buy',qty:'2',limitPrice:'46.10',timeInForce:'day'}}};
const order={id:'broker-fill',client_order_id:intent.clientOrderId,symbol:'HPE',side:'buy',qty:'2.0',filled_qty:'2.000',filled_avg_price:'45.8495',filled_at:'2026-11-17T18:28:22.426123Z',limit_price:'46.10',type:'limit',time_in_force:'day',extended_hours:false,order_class:'simple',asset_class:'us_equity',status:'filled'};
const position={symbol:'HPE',qty:'2.545714487',qty_available:'0.545714487',avg_entry_price:'41',current_price:'46.00',market_value:'117.102866402',cost_basis:'104.374293967',unrealized_pl:'12.728572435',unrealized_plpc:'0.12195121951219512'};
test('app-order price change uses its exact fill price rather than combined holding average cost',()=>{
 assert.equal(typeof api.tradeValuation,'function');const value=api.tradeValuation(intent,{position,brokerOrder:order,checkedAt:AT});
 assert.equal(value.fillAveragePrice,intent.filledAveragePrice);assert.equal(value.currentPrice,'46.00');
 assert.ok(Math.abs(value.priceChangeSinceFillPercent-(46/45.8495-1)*100)<1e-8);
 assert.equal(value.attributableUnrealizedPl,null);assert.equal(value.timeHeldSeconds,null);
 assert.equal(value.filledAt,'2026-11-17T18:28:22.426Z');assert.equal(value.elapsedSinceFillSeconds,157);assert.equal(value.fillTimeStatus,'verified');
 assert.equal(value.markTimestamp,null);assert.equal(value.markIsExecutable,false);
});
test('fill time is unknown without matching exact broker evidence, never taken from journal update or creation',()=>{
 assert.equal(typeof api.tradeValuation,'function');
 for(const change of [null,{...order,id:'other'},{...order,filled_qty:'1'},{...order,filled_avg_price:'45.80'},{...order,filled_at:'tomorrow'},{...order,filled_at:'2026-11-17T19:00:00Z'},{...order,filled_at:'2026-11-17T18:19:00Z'},{...order,side:'sell'}]){
  const value=api.tradeValuation(intent,{position,brokerOrder:change,checkedAt:AT});assert.equal(value.filledAt,null);assert.equal(value.elapsedSinceFillSeconds,null);assert.equal(value.fillTimeStatus,'unavailable');
 }
});
test('sold or unmarked holdings do not invent a current price, per-lot P&L, or hold duration',()=>{
 assert.equal(typeof api.tradeValuation,'function');
 for(const p of [undefined,{...position,current_price:undefined},{...position,current_price:'NaN'},{...position,symbol:'OTHER'}]){
  const value=api.tradeValuation(intent,{position:p,brokerOrder:order,checkedAt:AT});assert.equal(value.currentPrice,null);assert.equal(value.priceChangeSinceFillPercent,null);assert.equal(value.attributableUnrealizedPl,null);
 }
 assert.equal(api.tradeValuation({...intent,filledQty:0,filledAveragePrice:null},{position,brokerOrder:order,checkedAt:AT}),null);
});
test('partial fills show the actual journal average while completion time remains unknown',()=>{
 assert.equal(typeof api.tradeValuation,'function');const partial={...intent,state:'PARTIALLY_FILLED',filledQty:1},broker={...order,status:'partially_filled',filled_qty:'1',filled_at:null};
 const value=api.tradeValuation(partial,{position,brokerOrder:broker,checkedAt:AT});assert.equal(value.fillAveragePrice,intent.filledAveragePrice);assert.equal(value.filledAt,null);
});
test('owner daily fields retain broker intraday P&L separately from the stock price change ratio',()=>{
 const [row]=api.ownerPositions([{...position,lastday_price:'44.00',change_today:'0.04545454545454545',unrealized_intraday_pl:'3.25',unrealized_intraday_plpc:'0.0325'}],{checkedAt:AT});
 assert.equal(row.previousClosePrice,'44.00');assert.equal(row.dayPriceChangePercent,4.54545455);assert.equal(row.dayUnrealizedPl,'3.25');assert.equal(row.dayUnrealizedPlPercent,3.25);
 assert.notEqual(row.dayUnrealizedPlPercent,row.dayPriceChangePercent);assert.equal(row.unrealizedPl,position.unrealized_pl);assert.equal(row.acquiredAt,null);
});
test('unknown or malformed daily observations remain null rather than inferred from total P&L',()=>{
 for(const values of [{},{lastday_price:'0',change_today:'NaN',unrealized_intraday_pl:'Infinity',unrealized_intraday_plpc:'private'},{lastday_price:null,change_today:0.1,unrealized_intraday_pl:null,unrealized_intraday_plpc:null}]){
  const [row]=api.ownerPositions([{...position,...values}],{checkedAt:AT});for(const field of ['previousClosePrice','dayPriceChangePercent','dayUnrealizedPl','dayUnrealizedPlPercent'])assert.equal(row[field],null);
 }
});
test('open-position totals use exact dollar sums and weighted bases, never average individual percentages',()=>{
 assert.equal(typeof api.ownerPositionTotals,'function');
 const rows=[{qty:'1',marketValue:'220',costBasis:'200',unrealizedPl:'20',dayUnrealizedPl:'20'},{qty:'1',marketValue:'1000',costBasis:'1000',unrealizedPl:'0',dayUnrealizedPl:'0'}];
 const totals=api.ownerPositionTotals(rows);assert.equal(totals.scope,'open_positions');assert.equal(totals.positionCount,2);assert.equal(totals.marketValue,'1220');assert.equal(totals.costBasis,'1200');assert.equal(totals.unrealizedPl,'20');assert.equal(totals.dayUnrealizedPl,'20');assert.equal(totals.unrealizedPlPercent,1.66666667);assert.equal(totals.dayUnrealizedPlPercent,1.66666667);
 assert.deepEqual(totals.coverage,{marketValue:'complete',costBasis:'complete',unrealizedPl:'complete',dayUnrealizedPl:'complete'});assert.match(totals.note,/closed.*cash.*dividends/i);
});
test('totals preserve decimal precision, exclude false zero coverage and keep empty percentages unknown',()=>{
 assert.equal(typeof api.ownerPositionTotals,'function');
 const a={qty:'0.1',marketValue:'0.1000000000000000001',costBasis:'0.1',unrealizedPl:'0.0000000000000000001',dayUnrealizedPl:'0.01'},b={qty:'0.2',marketValue:'0.2',costBasis:'0.2',unrealizedPl:'0',dayUnrealizedPl:'-0.01'};
 let out=api.ownerPositionTotals([a,b]);assert.equal(out.marketValue,'0.3000000000000000001');assert.equal(out.unrealizedPl,'0.0000000000000000001');assert.equal(out.dayUnrealizedPl,'0');
 out=api.ownerPositionTotals([a,{...b,costBasis:null,dayUnrealizedPl:null}]);assert.equal(out.costBasis,null);assert.equal(out.dayUnrealizedPl,null);assert.equal(out.unrealizedPlPercent,null);assert.equal(out.dayUnrealizedPlPercent,null);assert.equal(out.marketValue,'0.3000000000000000001');assert.equal(out.coverage.dayUnrealizedPl,'partial');
 out=api.ownerPositionTotals([]);assert.equal(out.marketValue,'0');assert.equal(out.costBasis,'0');assert.equal(out.unrealizedPl,'0');assert.equal(out.dayUnrealizedPl,'0');assert.equal(out.unrealizedPlPercent,null);assert.equal(out.dayUnrealizedPlPercent,null);
});
test('shorts and nonpositive bases cannot manufacture long-portfolio percentage returns',()=>{
 assert.equal(typeof api.ownerPositionTotals,'function');
 const normal={qty:'1',marketValue:'100',costBasis:'90',unrealizedPl:'10',dayUnrealizedPl:'1'};
 let out=api.ownerPositionTotals([{...normal,qty:'-1'}]);assert.equal(out.unrealizedPlPercent,null);assert.equal(out.dayUnrealizedPlPercent,null);
 out=api.ownerPositionTotals([{...normal,costBasis:'0',dayUnrealizedPl:'100'}]);assert.equal(out.unrealizedPlPercent,null);assert.equal(out.dayUnrealizedPlPercent,null);
 out=api.ownerPositionTotals([{...normal,marketValue:'0',dayUnrealizedPl:'1'},normal]);assert.equal(out.dayUnrealizedPlPercent,null);
 out=api.ownerPositionTotals([{...normal,costBasis:'-1'}]);assert.equal(out.unrealizedPlPercent,null);
});
test('account summary separates no-borrowing cash from equity change against the configured starting balance',()=>{
 assert.equal(typeof api.ownerAccountSummary,'function');
 const result=api.ownerAccountSummary({cash:'2100.00',non_marginable_buying_power:'2050.25',equity:'2900.00'},{initialCapital:'3000.00'});
 assert.deepEqual(result,{currency:'USD',availableCash:'2050.25',availableCashBasis:'cash_capped_by_non_marginable_buying_power',initialCapital:'3000',initialCapitalSource:'owner_configured',equityChange:'-100',equityChangePercent:-3.33333333,performanceBasis:'account_equity_vs_initial_capital',cashFlowAdjusted:false});
 assert.equal(api.ownerAccountSummary({cash:'100',non_marginable_buying_power:'9000',equity:'3300'},{initialCapital:'3000'}).availableCash,'100');
 assert.equal(api.ownerAccountSummary({cash:'100',non_marginable_buying_power:'100',equity:'3300'},{initialCapital:'3000'}).equityChangePercent,10);
 assert.equal(api.ownerAccountSummary({cash:'0',non_marginable_buying_power:'0',equity:'0'},{initialCapital:'3000'}).equityChangePercent,-100);
});
test('account summary preserves exact decimal differences and never rounds cash upward',()=>{
 assert.equal(typeof api.ownerAccountSummary,'function');
 const result=api.ownerAccountSummary({cash:'100.000000000000000002',non_marginable_buying_power:'100.000000000000000001',equity:'3000.000000000000000001'},{initialCapital:'3000.000000000000000000'});
 assert.equal(result.availableCash,'100.000000000000000001');assert.equal(result.equityChange,'0.000000000000000001');assert.equal(result.initialCapital,'3000');
 for(const values of [{cash:'-0.01',non_marginable_buying_power:'100'},{cash:'100',non_marginable_buying_power:'-0.01'},{cash:'-0',non_marginable_buying_power:'-0'}])assert.equal(api.ownerAccountSummary(values).availableCash,'0');
});
test('unavailable account fields and invalid initial capital stay unknown without a hardcoded baseline',()=>{
 assert.equal(typeof api.ownerAccountSummary,'function');
 const normal={cash:'100',non_marginable_buying_power:'100',equity:'3000'};
 for(const invalid of [undefined,null,'','NaN','Infinity','1e3','01',' 100',100]){
  for(const field of ['cash','non_marginable_buying_power'])assert.equal(api.ownerAccountSummary({...normal,[field]:invalid},{initialCapital:'3000'}).availableCash,null);
  const equity=api.ownerAccountSummary({...normal,equity:invalid},{initialCapital:'3000'});assert.equal(equity.equityChange,null);assert.equal(equity.equityChangePercent,null);assert.equal(equity.initialCapital,'3000');
 }
 for(const invalid of [undefined,null,'','0','-1','NaN','Infinity','1e3','03000','3000 ',3000]){
  const result=api.ownerAccountSummary(normal,{initialCapital:invalid});for(const field of ['initialCapital','initialCapitalSource','equityChange','equityChangePercent'])assert.equal(result[field],null);assert.equal(result.availableCash,'100');
 }
 assert.equal(api.ownerAccountSummary(normal).initialCapital,null);
 assert.equal(api.ownerAccountSummary(undefined,{initialCapital:'3000'}).availableCash,null);
});

test('the holdings view refuses the same venues as the review gate, never offering a Sell that must fail',async()=>{
 // The owner tapped Sell on CFR after it moved to TXSE and the review came back
 // ASSET_UNAVAILABLE. The button was enabled because this view checked policy
 // membership and asset class but never the venue, so the two gates disagreed.
 const {LIVE_POLICY}=await import('../src/live-risk.mjs');
 const base={...position,qty:'2',qty_available:'2'};
 const account={status:'ACTIVE',trading_blocked:false,account_blocked:false};
 const rowFor=exchange=>api.ownerPositions([exchange===undefined?base:{...base,exchange}],{checkedAt:AT,account})[0];
 // Anything this view clears, the review gate must accept.
 for(const exchange of LIVE_POLICY.listedExchanges){
  const row=rowFor(exchange);
  assert.deepEqual(row.sellBlockers,[],`${exchange} must clear the holdings view`);
  assert.equal(row.canPrepareSell,true);
 }
 for(const exchange of ['OTC','PINK','','txse','NYSE ']){
  const row=rowFor(exchange);
  assert.ok(row.sellBlockers.includes('UNSUPPORTED_EXCHANGE'),`${exchange} must be blocked`);
  assert.equal(row.canPrepareSell,false);
 }
 // Absence is not a refusal: payloads without the field behave as before.
 for(const exchange of [undefined,null]){
  assert.equal(rowFor(exchange).sellBlockers.includes('UNSUPPORTED_EXCHANGE'),false);
 }
 // The venue blocker is its own reason, not folded into the asset one, so the
 // desk can say which thing is wrong.
 assert.equal(rowFor('OTC').sellBlockers.includes('UNSUPPORTED_ASSET'),false);
});

test('the Sell button follows the review gate: live beside a protective stop, dead beside anything else',()=>{
 // The view and the gate must refuse the same things. Hiding Sell for an order
 // the gate would now accept is the same drift as offering one it refuses --
 // this is the screen the owner decides on, and a desk that hides the only
 // route out of a stranded stub is as broken as one that promises a failure.
 const held={symbol:'HPE',qty:'2.4964',qty_available:'0.4964',avg_entry_price:'41',current_price:'46.00',
  market_value:'114.83',cost_basis:'102.35',unrealized_pl:'12.48',unrealized_plpc:'0.12'};
 const stop={id:'native-stop',client_order_id:'native-stop-client',symbol:'HPE',side:'sell',
  type:'trailing_stop',status:'new',qty:'2',filled_qty:'0',time_in_force:'gtc'};
 const account={status:'ACTIVE',trading_blocked:false,account_blocked:false};
 const row=orders=>api.ownerPositions([held],{orders,account,checkedAt:AT})[0];

 const beside=row([stop]);
 assert.equal(beside.sellBlockers.includes('OPEN_ORDER'),false,'a protective stop reserves only its own shares');
 assert.equal(beside.canPrepareSell,true,'so the free remainder can be sold from the screen');
 assert.equal(beside.qtyAvailable,'0.4964','and the quantity offered is the broker-reported free part');

 // A resting limit or any other open order still takes the button away.
 for(const other of [{...stop,type:'limit',limit_price:'50.00'},{...stop,side:'buy',type:'stop'},{...stop,status:'filled'}]){
  const blocked=row([other]);
  assert.equal(blocked.sellBlockers.includes('OPEN_ORDER'),true,JSON.stringify(other));
  assert.equal(blocked.canPrepareSell,false);
 }
});
