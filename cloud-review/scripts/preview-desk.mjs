// Dev-only synthetic desk state for scripts/preview.mjs: the pending cards and
// reviewed protective stops that normally come from the live trading service.
// Unlike scripts/preview-broker.mjs, this one DOES replace server logic -- the
// real service needs an activated cash-only configuration and writes execution
// journal rows, which a layout preview must never do. So treat what this file
// renders as evidence about the BROWSER only; the server's own decision path is
// covered by tests/live-trading.test.mjs and the runtime smoke suite.
//
// decide() refuses every decision. The preview must not be able to look like it
// approved something.
const uuid=n=>`${n}${'1'.repeat(7)}-1111-4111-8111-${'1'.repeat(12)}`;
const hash=c=>c.repeat(64);
const iso=at=>new Date(at).toISOString();

export function previewDesk({now=Date.now}={}){
  const at=now(),stamp=iso(at);
  // The evidence has to cover the symbol the card is for, or the desk refuses
  // approval and the enabled state never gets exercised in the preview.
  const evidence=(issued,symbol)=>({version:1,contextReceiptId:uuid('6'),contextHash:hash('c'),
    issuedAt:iso(issued),createBefore:iso(issued+120_000),validUntil:iso(issued+900_000),
    symbols:[symbol],quotesAsOf:[{symbol,timestamp:iso(issued)}],sourceVerification:'unverified'});
  const base=overrides=>({mode:'live',policyVersion:'cash-only-v1',origin:'claude',payloadHash:hash('b'),
    state:'PENDING',createdAt:stamp,expiresAt:iso(at+900_000),updatedAt:stamp,
    evidence:evidence(at-1000,overrides.payload?.order?.symbol??'AAPL'),
    filledQty:0,remainingQty:0,reservedCash:0,brokerStatus:null,brokerOrderId:null,clientOrderId:null,
    dispatchStartedAt:null,reason:null,approval:null,...overrides});
  const source=[{title:'Synthetic preview source',url:'https://example.com/preview'}];
  const intents=[
    // A protected buy: estimated cost, stop distance, worst case in dollars.
    base({id:uuid('a'),payload:{order:{symbol:'NVDA',side:'buy',qty:'4',limitPrice:'188.40',timeInForce:'day'},
      protection:{type:'stop',stopPrice:'173.00',timeInForce:'gtc',extendedHours:false},
      rationale:'Invented preview rationale. This is not research and not a recommendation.',
      risk:'Invented preview risk note.',sources:source}}),
    // An exit pair: target, reward:risk and the break-even win rate.
    base({id:uuid('b'),payload:{order:{symbol:'AVGO',side:'buy',qty:'3',limitPrice:'342.00',timeInForce:'day'},
      protection:{type:'stop',stopPrice:'318.00',timeInForce:'gtc',extendedHours:false,takeProfitPrice:'396.00'},
      rationale:'Invented preview rationale for an exit pair.',risk:'Invented preview risk note.',sources:source}}),
    // A sell: estimated proceeds rather than a cost.
    base({id:uuid('c'),payload:{order:{symbol:'MSFT',side:'sell',qty:'2',limitPrice:'418.00',timeInForce:'day'},
      rationale:'Invented preview rationale for a trim.',risk:'Invented preview risk note.',sources:source}}),
    // Refused before dispatch, so Today must show it as a notification and say
    // plainly that nothing reached Alpaca.
    base({id:uuid('d'),state:'REJECTED',reason:'PRICE_MOVED',updatedAt:iso(at-25*60_000),
      payload:{order:{symbol:'ORCL',side:'sell',qty:'3',limitPrice:'231.00',timeInForce:'day'},
        rationale:'Invented preview rationale.',risk:'Invented preview risk note.',sources:source}}),
  ];
  const child=(key,symbol,overrides)=>({id:uuid(key),parentId:uuid('9'),parentPayloadHash:hash('b'),
    symbol,qty:1,filledQty:0,state:'ACKNOWLEDGED',stopPrice:'1.00',filledAveragePrice:null,lastFillAt:null,reason:null,...overrides});
  const protection={automaticNewPositionProtection:true,guaranteedFill:false,
    positions:[
      {symbol:'AAPL',coverage:'full',heldQty:'12',protectedQty:'12',unprotectedQty:'0'},
      {symbol:'MSFT',coverage:'partial',heldQty:'8',protectedQty:'4',unprotectedQty:'4'},
      {symbol:'NVDA',coverage:'none',heldQty:'5',protectedQty:'0',unprotectedQty:'5'},
      {symbol:'ORCL',coverage:'unknown',heldQty:'3',protectedQty:null,unprotectedQty:null},
    ],
    reviewedChildren:[
      child('1','AAPL',{qty:12,stopPrice:'208.00'}),
      child('2','MSFT',{qty:4,stopPrice:'392.00'}),
      // Already sold by the broker without a further approval: Today has to say so.
      child('3','AMD',{qty:6,filledQty:6,state:'FILLED',stopPrice:'154.00',filledAveragePrice:'153.62',lastFillAt:iso(at-3*86_400_000)}),
    ],
    unresolvedProtection:1};
  const trading={configured:true,enabled:true,mode:'live',accountLabel:'Synthetic preview account',
    policyVersion:'cash-only-v1',blockReasons:[],requiresCashOnlyActivation:false,claudeDraftsEnabled:true,
    limits:{grossPercent:80,namePercent:5,sectorPercent:25},checkedAt:stamp};
  const refuse=()=>{throw Object.assign(new Error('The preview desk cannot submit, approve or cancel anything.'),{status:403});};
  return {status:async()=>({enabled:true}),list:async()=>({intents,trading,protection}),
    create:refuse,decide:refuse,activate:refuse,claudeAccess:refuse,pause:refuse,cancelProtection:refuse};
}
