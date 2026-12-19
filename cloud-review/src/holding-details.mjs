import {createAlpacaClient} from './alpaca.mjs';
import {readMarketNews} from './market-data.mjs';
import {getPortfolioReview} from './portfolio-review.mjs';
import {hashTradeIntent,normalizeStoredTradePayload,isProtectCard,intentSymbol} from './trade-intents.mjs';
import {ReviewError} from './errors.mjs';
import {foreignBrokerStops} from './broker-stops.mjs';

const DAY=86400000,SYMBOL=/^[A-Z][A-Z0-9.-]{0,14}$/,UUID=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const amount=value=>typeof value==='string'&&value.length<=64&&/^-?(?:0|[1-9]\d*)(?:\.\d{1,18})?$/.test(value)&&Math.abs(Number(value))<=1e12;
const iso=at=>new Date(at).toISOString();
const fail=(status,message)=>{throw new ReviewError(status,message);};
const dividendNote='Broker-recorded DIV cash activities only, selected by activity creation time. Totals cover the returned matching-symbol records, not lifetime income, future yield, other distribution types, fees or withholding. Activity date may be a settlement date; current holdings may differ from shares that earned a payment.';
const evaluationNote='Dated portfolio metrics are observations, not a stored hold recommendation. Only saved Claude proposals include a rationale; per-holding hold reasoning is not routinely stored. Neither past metrics nor proposals authorize a new order.';
function sum(values){
 const scale=18,unit=10n**18n;let total=0n;
 for(const value of values){const negative=value.startsWith('-'),[whole,fraction='']=(negative?value.slice(1):value).split('.');total+=(negative?-1n:1n)*(BigInt(whole)*unit+BigInt(fraction.padEnd(scale,'0')));}
 const negative=total<0n;if(negative)total=-total;const fraction=(total%unit).toString().padStart(scale,'0').replace(/0+$/,'');
 return `${negative?'-':''}${total/unit}${fraction?'.'+fraction:''}`;
}
async function dividends(client,symbol,at){
 const base={status:'unavailable',currency:'USD',windowStart:iso(at-365*DAY),windowEnd:iso(at),windowBasis:'activity_created_at',coverageComplete:false,pagesRead:0,records:[],totalNetAmount:null,reason:'DIVIDENDS_UNAVAILABLE',note:dividendNote};
 const seen=new Set();let cursor,complete=false,partial=false;
 try{
  for(let page=0;page<2;page++){
   const rows=await client.getDividendActivities({after:base.windowStart,until:base.windowEnd,...(cursor?{pageToken:cursor}:{})});
   if(!Array.isArray(rows)||rows.length>100)throw Error();base.pagesRead++;
   for(const row of rows){
    if(seen.has(row.id)){partial=true;continue;}seen.add(row.id);
    if(row.symbol!==symbol)continue;
    if(row.status!==undefined&&row.status!=='executed'){partial=true;continue;}
    if(row.activity_type!=='DIV'||!amount(row.net_amount))throw Error();
    base.records.push({date:row.date,netAmount:row.net_amount,qty:amount(row.qty)?row.qty:null,perShareAmount:amount(row.per_share_amount)?row.per_share_amount:null});
   }
   if(rows.length<100){complete=true;break;}
   const next=rows.at(-1).id;if(typeof next!=='string'||!next||next===cursor){partial=true;break;}cursor=next;
  }
 }catch{partial=true;}
 if(!base.pagesRead)return base;
 base.coverageComplete=complete&&!partial;base.status=base.coverageComplete?'available':'partial';base.reason=base.coverageComplete?null:'DIVIDENDS_INCOMPLETE';
 base.totalNetAmount=base.records.length||base.coverageComplete?sum(base.records.map(row=>row.netAmount)):null;return base;
}
function unavailableNews(at){return{requested:true,status:'unavailable',reason:'PROVIDER_UNAVAILABLE',retrievedAt:iso(at),queryThrough:iso(at-15*60000),possibleDelayMinutes:15,coverage:'Up to 10 provider news headlines. The latest 15 minutes are excluded; publication or provider delays may be longer. Not exhaustive or real-time.',moreAvailable:false,articles:[]};}
async function evaluations(env,symbol,at){
 const empty={status:'unavailable',reason:'EVALUATIONS_UNAVAILABLE',snapshot:null,proposals:[],note:evaluationNote};
 try{
  const results=await env.DB.batch([
   env.DB.prepare("SELECT p.id FROM portfolio_reviews p WHERE p.owner='owner' AND p.account_id=? AND p.mode='live' AND p.created_at BETWEEN ? AND ? AND EXISTS(SELECT 1 FROM json_each(p.payload,'$.positions') j WHERE json_extract(j.value,'$.symbol')=?) ORDER BY p.created_at DESC,p.id DESC LIMIT 1").bind(env.ALPACA_EXPECTED_ACCOUNT_ID,at-90*DAY,at,symbol),
   env.DB.prepare("SELECT t.* FROM trade_intents t LEFT JOIN claude_trade_receipts r ON r.intent_id=t.id AND r.owner=t.owner AND r.account_id=t.account_id AND r.mode=t.mode WHERE (r.intent_id IS NOT NULL OR json_extract(t.payload,'$.pairLeg.pairId') IS NOT NULL) AND t.owner='owner' AND t.account_id=? AND t.mode='live' AND t.created_at BETWEEN ? AND ? AND COALESCE(json_extract(t.payload,'$.order.symbol'),json_extract(t.payload,'$.protect.symbol'))=? ORDER BY t.created_at DESC,t.id DESC LIMIT 5").bind(env.ALPACA_EXPECTED_ACCOUNT_ID,iso(at-90*DAY),iso(at),symbol)
  ]);
  let snapshot=null;const id=results[0].results[0]?.id;
  if(id){const saved=await getPortfolioReview(env,{id,owner:'owner'});const position=saved.positions.find(row=>row.symbol===symbol);if(!position||saved.source.url!==`${env.APP_ORIGIN}/api/trading/portfolio-reviews/${id}`)throw Error();snapshot={id:saved.id,asOf:saved.asOf,validUntil:saved.validUntil,source:saved.source,position};}
  const proposals=[];
  for(const row of results[1].results){
   const payload=normalizeStoredTradePayload(JSON.parse(row.payload)),evidence=row.evidence?JSON.parse(row.evidence):null;
   if(!UUID.test(row.id)||intentSymbol(payload)!==symbol||await hashTradeIntent({id:row.id,owner:row.owner,accountId:row.account_id,mode:row.mode,policyVersion:row.policy_version,payload,evidence,createdAt:row.created_at,expiresAt:row.expires_at})!==row.payload_hash)throw Error();
   // A protect card has no side, quantity-to-buy or limit price. It is named
   // for what it is, with the stop it placed, so the holding's own history
   // shows when protection was added and not only when shares were bought.
   proposals.push(isProtectCard(payload)
    ?{id:row.id,createdAt:row.created_at,state:row.state,side:'protect',qty:payload.protect.qty,limitPrice:null,stopPrice:payload.protect.stopPrice,rationale:payload.rationale,risk:payload.risk}
    :{id:row.id,createdAt:row.created_at,state:row.state,side:payload.order.side,qty:payload.order.qty,limitPrice:payload.order.limitPrice,rationale:payload.rationale,risk:payload.risk});
  }
  return {...empty,status:'available',reason:null,snapshot,proposals};
 }catch{return empty;}
}

/** Owner-only display data. No approval, context mint, broker mutation or cache. */
export async function readHoldingDetails(env,{symbol,owner}={}, {now=Date.now,clientFactory=createAlpacaClient,readNews=readMarketNews}={}){
 if(owner!=='owner')fail(404,'Holding not found.');
 if(typeof symbol!=='string'||!SYMBOL.test(symbol))fail(400,'Request one uppercase stock symbol.');
 const at=now();if(!Number.isSafeInteger(at)||at<365*DAY)fail(503,'Holding details are unavailable.');
 if(env?.ALPACA_READ_MODE!=='live'||['ALPACA_READ_KEY','ALPACA_READ_SECRET','ALPACA_EXPECTED_ACCOUNT_ID'].some(key=>typeof env[key]!=='string'||!env[key]))fail(503,'The brokerage connection is unavailable.');
 let client,positions;
 try{
  client=clientFactory({keyId:env.ALPACA_READ_KEY,secretKey:env.ALPACA_READ_SECRET,mode:'live',expectedAccountId:env.ALPACA_EXPECTED_ACCOUNT_ID,timeoutMs:4000});
  const [account,held]=await Promise.all([client.getAccount(),client.getPositions()]);
  if(account?.id!==env.ALPACA_EXPECTED_ACCOUNT_ID||!Array.isArray(held)||held.length>1000||new Set(held.map(p=>p.symbol)).size!==held.length)throw Error();positions=held;
 }catch{fail(503,'Current holdings could not be verified. Refresh to try again.');}
 const position=positions.find(row=>row.symbol===symbol);
 if(!position||!amount(position.qty)||Number(position.qty)===0)fail(404,'This symbol is not currently held.');
 const [cash,news,saved,brokerStops]=await Promise.all([dividends(client,symbol,at),Promise.resolve().then(()=>readNews(env,{symbol},{now})).catch(()=>unavailableNews(now())),evaluations(env,symbol,at),
  // null means "could not check", never "none": an empty list would tell the
  // owner nothing is reserving shares when the read simply failed.
  Promise.resolve().then(()=>client.getOrders({status:'open'})).then(orders=>foreignBrokerStops(env.DB,orders,symbol)).catch(()=>null)]);
 return {schemaVersion:1,symbol,checkedAt:iso(at),canExecute:false,dividends:cash,news,evaluations:saved,brokerStops};
}
