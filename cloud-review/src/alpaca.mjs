// This transport is not an approval or risk engine. Callers must durably bind an
// approved intent, validate a fresh snapshot and reserve cash before submission.
// Live writes are disabled by default and require an explicit trusted caller
// capability after human authorization. Cancellation is one explicitly bound
// order ID only; no arbitrary PATCH or ambiguous-request retry is exposed.
const ORIGINS = Object.freeze({paper:'https://paper-api.alpaca.markets',live:'https://api.alpaca.markets'});
const DATA_ORIGIN = 'https://data.alpaca.markets';
const MAX_BODY = 2_000_000;
const SYMBOL = /^[A-Z][A-Z0-9.-]{0,14}$/;
const CLIENT_ID = /^[A-Za-z0-9_-]{1,48}$/;
const DECIMAL = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
const own = (value,key) => Object.prototype.hasOwnProperty.call(value,key);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value,max=128) => typeof value === 'string' && value.length>0 && value.length<=max && !/[\u0000-\u001f\u007f]/.test(value);
const decimal = value => (typeof value === 'number' || typeof value === 'string') && DECIMAL.test(String(value)) && Number.isFinite(Number(value));
const instant = value => typeof value==='string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) && Number.isFinite(Date.parse(value));
const calendarDate = value => typeof value==='string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().slice(0,10)===value;
const calendarTime = value => typeof value==='string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);

function normalizedDecimal(value) {
  if(!decimal(value)||String(value).length>128)return null;
  const [whole,fraction='']=String(value).split('.');
  const trimmed=fraction.replace(/0+$/,'');
  return trimmed?`${whole}.${trimmed}`:whole;
}
function sameDecimal(left,right) {
  const normalized=normalizedDecimal(left);
  return normalized!==null&&normalized===normalizedDecimal(right);
}
function validQuantity(value) {
  if(!['number','string'].includes(typeof value))return false;
  const raw=String(value);
  // Alpaca truncates excess fractional precision. Reject it here so the exact
  // approved quantity survives transport instead of silently changing size.
  if(raw.length>32||!/^(?:0|[1-9]\d*)(?:\.\d{1,9})?$/.test(raw))return false;
  const [whole,fraction='']=raw.split('.');
  const units=BigInt(whole)*1_000_000_000n+BigInt(fraction.padEnd(9,'0'));
  return units>0n&&units<=1_000_000_000_000_000n;
}

export class AlpacaError extends Error {
  constructor(code, {status=null,outcome='READ_FAILED',retryable=false}={}) {
    // Never include broker messages, credentials, URLs, request bodies or a
    // transport exception as a cause. Those can contain private account data.
    super(`Broker request failed (${code}).`);
    this.name='AlpacaError';this.code=code;this.status=status;this.outcome=outcome;this.retryable=retryable;
  }
}

function invalid(code='INVALID_REQUEST') {
  return new AlpacaError(code,{outcome:'NOT_SUBMITTED'});
}

function responseCheck(condition,write=false) {
  if(!condition) throw new AlpacaError('INVALID_RESPONSE',{outcome:write?'UNKNOWN':'READ_FAILED'});
}

function symbol(value) {
  if(typeof value!=='string'||!SYMBOL.test(value)) throw invalid();
  return value;
}

function clientId(value) {
  if(typeof value!=='string'||!CLIENT_ID.test(value)) throw invalid();
  return value;
}

function accountResponse(value,expectedAccountId) {
  responseCheck(object(value)&&text(value.id)&&text(value.status)&&decimal(value.cash)&&decimal(value.equity)&&
    typeof value.trading_blocked==='boolean'&&typeof value.account_blocked==='boolean'&&
    (!own(value,'buying_power')||decimal(value.buying_power))&&
    (!own(value,'trade_suspended_by_user')||typeof value.trade_suspended_by_user==='boolean')&&
    (!own(value,'pattern_day_trader')||typeof value.pattern_day_trader==='boolean')&&
    (!own(value,'daytrade_count')||(Number.isSafeInteger(value.daytrade_count)&&value.daytrade_count>=0)));
  if(expectedAccountId&&value.id!==expectedAccountId) throw new AlpacaError('ACCOUNT_MISMATCH');
  return value;
}

function configurationResponse(value,write=false) {
  responseCheck(object(value)&&typeof value.no_shorting==='boolean'&&
    ['1','2','4'].includes(value.max_margin_multiplier)&&
    (!own(value,'fractional_trading')||typeof value.fractional_trading==='boolean')&&
    (!own(value,'suspend_trade')||typeof value.suspend_trade==='boolean')&&
    (!own(value,'closing_transactions_only')||typeof value.closing_transactions_only==='boolean')&&
    (!own(value,'max_options_trading_level')||(Number.isInteger(value.max_options_trading_level)&&value.max_options_trading_level>=0&&value.max_options_trading_level<=3)),write);
  // Some live accounts omit this optional field even after a configuration
  // update. Absence does not prove options permissions are disabled. The
  // execution policy independently restricts accepted assets to US equities.
  if(write==='shorting')responseCheck(value.no_shorting===false&&value.max_margin_multiplier==='2'&&
    (!own(value,'max_options_trading_level')||value.max_options_trading_level===0),true);
  else if(write)responseCheck(value.no_shorting===true&&value.max_margin_multiplier==='1'&&
    (!own(value,'max_options_trading_level')||value.max_options_trading_level===0),true);
  return value;
}

function orderResponse(value,write=false,expected=null) {
  responseCheck(object(value)&&text(value.id)&&text(value.client_order_id)&&text(value.symbol)&&
    ['buy','sell'].includes(value.side)&&decimal(value.qty)&&Number(value.qty)>0&&
    typeof value.filled_qty==='string'&&value.filled_qty.length<=32&&
    /^(?:0|[1-9]\d*)(?:\.\d{1,9})?$/.test(value.filled_qty)&&Number(value.filled_qty)<=Number(value.qty)&&
    text(value.status)&&text(value.type)&&text(value.time_in_force)&&
    (value.limit_price===null||value.limit_price===undefined||decimal(value.limit_price)),write);
  if(expected) responseCheck(value.client_order_id===expected.client_order_id&&value.symbol===expected.symbol&&
    value.side===expected.side&&sameDecimal(value.qty,expected.qty)&&
    sameDecimal(value.limit_price,expected.limit_price)&&value.type==='limit'&&
    value.time_in_force===expected.time_in_force&&value.extended_hours===false,write);
  return value;
}

function limitOrder(input) {
  const keys=['client_order_id','symbol','side','qty','limit_price','type','time_in_force','extended_hours'];
  if(!object(input)||keys.some(key=>!own(input,key))||Object.keys(input).some(key=>!keys.includes(key))||
    typeof input.client_order_id!=='string'||!CLIENT_ID.test(input.client_order_id)||
    typeof input.symbol!=='string'||!SYMBOL.test(input.symbol)||!['buy','sell'].includes(input.side)||
    !validQuantity(input.qty)||
    !decimal(input.limit_price)||Number(input.limit_price)<=0||Number(input.limit_price)>1_000_000_000||
    String(input.limit_price).split('.')[1]?.length>(Number(input.limit_price)>=1?2:4)||
    input.type!=='limit'||!['day','gtc','ioc'].includes(input.time_in_force)||input.extended_hours!==false) throw invalid('INVALID_ORDER');
  // Exact caller quantity and limit are retained as decimal strings; no sizing,
  // rounding, notional conversion or market-price fallback occurs here. A GTC
  // life is only ever the caller's own; this never widens 'day' into 'gtc'.
  return {client_order_id:input.client_order_id,symbol:input.symbol,side:input.side,
    qty:String(input.qty),limit_price:String(input.limit_price),type:'limit',time_in_force:input.time_in_force,extended_hours:false};
}

function protectiveStop(input) {
  const keys=['client_order_id','symbol','side','qty','stop_price','type','time_in_force','extended_hours'];
  if(!object(input)||keys.some(key=>!own(input,key))||Object.keys(input).some(key=>!keys.includes(key))||
    // 'buy' is a short's protective stop: it closes the short if the price
    // rises through it. The order is otherwise identical in every term.
    !CLIENT_ID.test(input.client_order_id)||!SYMBOL.test(input.symbol)||!['sell','buy'].includes(input.side)||
    typeof input.qty!=='string'||!/^[1-9]\d{0,8}$/.test(input.qty)||
    typeof input.stop_price!=='string'||!decimal(input.stop_price)||Number(input.stop_price)<=0||Number(input.stop_price)>1e9||
    (input.stop_price.split('.')[1]?.length??0)>(Number(input.stop_price)>=1?2:4)||
    input.type!=='stop'||input.time_in_force!=='gtc'||input.extended_hours!==false)throw invalid('INVALID_ORDER');
  return {...input};
}

// A reviewed exit pair: the same stop, plus a limit above the entry, submitted
// as one one-cancels-other order so the broker owns the mutual cancellation.
// Two independent sell orders cannot express this, because the first would
// reserve the shares and the second would be refused for lack of them.
// extended_hours is deliberately absent: Alpaca does not support it for these
// and omitting a field is safer than asserting a value for it.
function protectiveExit(input) {
  const keys=['client_order_id','symbol','side','qty','type','time_in_force','order_class','take_profit','stop_loss'];
  const price=value=>typeof value==='string'&&decimal(value)&&Number(value)>0&&Number(value)<=1e9&&
    (value.split('.')[1]?.length??0)<=(Number(value)>=1?2:4);
  if(!object(input)||keys.some(key=>!own(input,key))||Object.keys(input).some(key=>!keys.includes(key))||
    typeof input.client_order_id!=='string'||!CLIENT_ID.test(input.client_order_id)||
    typeof input.symbol!=='string'||!SYMBOL.test(input.symbol)||input.side!=='sell'||
    typeof input.qty!=='string'||!/^[1-9]\d{0,8}$/.test(input.qty)||
    input.type!=='limit'||input.time_in_force!=='gtc'||input.order_class!=='oco'||
    !object(input.take_profit)||Object.keys(input.take_profit).join(',')!=='limit_price'||!price(input.take_profit.limit_price)||
    !object(input.stop_loss)||Object.keys(input.stop_loss).join(',')!=='stop_price'||!price(input.stop_loss.stop_price)||
    Number(input.take_profit.limit_price)<=Number(input.stop_loss.stop_price))throw invalid('INVALID_ORDER');
  return {client_order_id:input.client_order_id,symbol:input.symbol,side:'sell',qty:String(input.qty),
    type:'limit',time_in_force:'gtc',order_class:'oco',
    take_profit:{limit_price:input.take_profit.limit_price},stop_loss:{stop_price:input.stop_loss.stop_price}};
}

async function boundedJSON(response,signal) {
  const advertised=Number(response.headers.get('content-length'));
  if(Number.isFinite(advertised)&&advertised>MAX_BODY) throw new Error('size');
  if(!response.body) throw new Error('body');
  const reader=response.body.getReader();
  const cancel=()=>{void reader.cancel().catch(()=>{});};
  signal.addEventListener('abort',cancel,{once:true});
  const chunks=[];let length=0;
  try {
    while(true) {
      const {done,value}=await reader.read();
      if(done)break;
      length+=value.byteLength;
      if(length>MAX_BODY){cancel();throw new Error('size');}
      chunks.push(value);
    }
    const bytes=new Uint8Array(length);let offset=0;
    for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.byteLength;}
    return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
  } finally {signal.removeEventListener('abort',cancel);reader.releaseLock();}
}

export function createAlpacaClient({keyId,secretKey,mode,expectedAccountId,allowLiveSubmission=false,fetchImpl=globalThis.fetch,timeoutMs=8_000,now=Date.now}={}) {
  if(!own(ORIGINS,mode)||!text(keyId,512)||!text(secretKey,512)||typeof fetchImpl!=='function'||
    !Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>30_000||typeof now!=='function'||
    typeof allowLiveSubmission!=='boolean'||(mode==='live'&&allowLiveSubmission&&!text(expectedAccountId))||
    (expectedAccountId!==undefined&&!text(expectedAccountId))) throw invalid('INVALID_CONFIG');
  const origin=ORIGINS[mode];

  async function request(path,{data=false,body,allowMissing=false,method}={}) {
    const write=body!==undefined||method==='DELETE';
    const outcome=write?'UNKNOWN':'READ_FAILED';
    const controller=new AbortController();let timer;
    const deadline=new Promise((_resolve,reject)=>{
      timer=setTimeout(()=>{reject(new AlpacaError('TIMEOUT',{outcome,retryable:true}));controller.abort();},timeoutMs);
    });
    const operation=(async()=>{
      let response;
      try {
        response=await fetchImpl(`${data?DATA_ORIGIN:origin}${path}`,{
          method:method??(write?'POST':'GET'),redirect:'manual',signal:controller.signal,
          headers:{'APCA-API-KEY-ID':keyId,'APCA-API-SECRET-KEY':secretKey,'Accept':'application/json',...(write?{'Content-Type':'application/json'}:{})},
          ...(body!==undefined?{body:JSON.stringify(body)}:{})
        });
      } catch {throw new AlpacaError('TRANSPORT_ERROR',{outcome,retryable:true});}
      if(response.status>=300&&response.status<400) throw new AlpacaError('REDIRECT_BLOCKED',{status:response.status,outcome});
      if(allowMissing&&response.status===404)return null;
      if(!response.ok) {
        let duplicate=false;
        if(write&&response.status===422) {
          try {
            const error=await boundedJSON(response,controller.signal);
            duplicate=typeof error?.message==='string'&&/client_order_id.*(?:unique|exist|duplicate)|(?:duplicate|existing).*client.?order/i.test(error.message);
          } catch {/* An unreadable error body cannot establish a definitive rejection. */
            throw new AlpacaError('INVALID_RESPONSE',{status:response.status,outcome});
          }
        }
        const rejected=write&&[400,401,403,404,405,422,429].includes(response.status)&&!duplicate;
        throw new AlpacaError('BROKER_REJECTED',{status:response.status,
          outcome:rejected?'REJECTED':outcome,retryable:response.status===429||response.status===408||response.status>=500});
      }
      if(method==='DELETE'){if(response.status!==204)throw new AlpacaError('INVALID_RESPONSE',{status:response.status,outcome});return {accepted:true};}
      try {return await boundedJSON(response,controller.signal);}
      catch {throw new AlpacaError('INVALID_RESPONSE',{status:response.status,outcome});}
    })();
    try {return await Promise.race([operation,deadline]);}
    finally {clearTimeout(timer);}
  }

  const client={
    mode,accountId:expectedAccountId??null,
    async getAccount(){return accountResponse(await request('/v2/account'),expectedAccountId);},
    async getAccountConfiguration(){return configurationResponse(await request('/v2/account/configurations'));},
    async setCashOnlyConfiguration(...args){
      if(args.length)throw invalid();
      if(mode==='live'&&!allowLiveSubmission)throw new AlpacaError('LIVE_EXECUTION_DISABLED',{outcome:'NOT_SUBMITTED'});
      const current=configurationResponse(await request('/v2/account/configurations'));
      const body={max_margin_multiplier:'1',no_shorting:true};
      // Alpaca rejects this field when options trading is already disabled.
      // A fresh broker observation selects only whether a downgrade is needed;
      // the caller cannot supply settings and no failed PATCH is retried.
      if(current.max_options_trading_level>0)body.max_options_trading_level=0;
      return configurationResponse(await request('/v2/account/configurations',{method:'PATCH',body}),true);
    },
    // The only other configuration writer, and the same shape: no caller-supplied
    // settings, one fixed body, no retry. Reached only from the owner's own
    // "Enable shorting" tap. Options stay off exactly as under cash-only.
    async setShortingConfiguration(...args){
      if(args.length)throw invalid();
      if(mode==='live'&&!allowLiveSubmission)throw new AlpacaError('LIVE_EXECUTION_DISABLED',{outcome:'NOT_SUBMITTED'});
      const current=configurationResponse(await request('/v2/account/configurations'));
      const body={max_margin_multiplier:'2',no_shorting:false};
      if(current.max_options_trading_level>0)body.max_options_trading_level=0;
      return configurationResponse(await request('/v2/account/configurations',{method:'PATCH',body}),'shorting');
    },
    async getClock(){
      const value=await request('/v2/clock');
      responseCheck(object(value)&&typeof value.is_open==='boolean'&&instant(value.timestamp)&&instant(value.next_open)&&instant(value.next_close));
      return value;
    },
    async getCalendar(start,end){
      if(!calendarDate(start)||!calendarDate(end)||start>end||Date.parse(end)-Date.parse(start)>365*86400000)throw invalid();
      const query=new URLSearchParams({start,end});
      const value=await request(`/v2/calendar?${query}`);
      responseCheck(Array.isArray(value)&&value.length<=366&&value.every(row=>object(row)&&calendarDate(row.date)&&row.date>=start&&row.date<=end&&calendarTime(row.open)&&calendarTime(row.close)&&row.open<row.close));
      responseCheck(new Set(value.map(row=>row.date)).size===value.length);
      return value;
    },
    async getPositions(){
      const value=await request('/v2/positions');
      responseCheck(Array.isArray(value)&&value.length<=1_000&&value.every(position=>object(position)&&text(position.symbol)&&decimal(position.qty)&&decimal(position.market_value)));
      responseCheck(new Set(value.map(position=>position.symbol)).size===value.length);
      return value;
    },
    // Dividend cash activities only. The range filters activity creation time,
    // not the settlement date returned in each record. No account/order write.
    async getDividendActivities(input){
      if(!object(input)||Object.keys(input).some(key=>!['after','until','pageToken'].includes(key))||
        !instant(input.after)||!instant(input.until)||Date.parse(input.after)>=Date.parse(input.until)||
        Date.parse(input.until)-Date.parse(input.after)>366*86400000||
        (input.pageToken!==undefined&&(!text(input.pageToken,256)||!/^[A-Za-z0-9:_.-]+$/.test(input.pageToken))))throw invalid();
      const query=new URLSearchParams({after:input.after,until:input.until,direction:'desc',page_size:'100',...(input.pageToken?{page_token:input.pageToken}:{})});
      const rows=await request(`/v2/account/activities/DIV?${query}`);
      const amount=value=>typeof value==='string'&&value.length<=64&&/^-?(?:0|[1-9]\d*)(?:\.\d{1,18})?$/.test(value)&&Math.abs(Number(value))<=1e12;
      responseCheck(Array.isArray(rows)&&rows.length<=100&&rows.every(row=>object(row)&&row.activity_type==='DIV'&&text(row.id,256)&&/^[A-Za-z0-9:_.-]+$/.test(row.id)&&
        (calendarDate(row.date)||instant(row.date))&&amount(row.net_amount)&&typeof row.symbol==='string'&&SYMBOL.test(row.symbol)&&
        (row.qty===undefined||amount(row.qty))&&(row.per_share_amount===undefined||amount(row.per_share_amount))&&
        (row.status===undefined||text(row.status,32))));
      responseCheck(new Set(rows.map(row=>row.id)).size===rows.length);return rows;
    },
    async getOrders({status='open',after,limit=500}={}){
      if(!['open','closed','all'].includes(status)||!Number.isSafeInteger(limit)||limit<1||limit>500||(after!==undefined&&!instant(after)))throw invalid();
      const query=new URLSearchParams({status,limit:String(limit),direction:'desc',nested:'false',...(after?{after}:{})});
      const value=await request(`/v2/orders?${query}`);
      responseCheck(Array.isArray(value)&&value.length<=limit);
      // The endpoint has no continuation cursor. A full page might omit another
      // order and therefore cash reservations; fail closed instead of guessing.
      if(value.length===limit)throw new AlpacaError('INCOMPLETE_ORDERS');
      value.forEach(item=>orderResponse(item));
      responseCheck(new Set(value.map(item=>item.id)).size===value.length);
      return value;
    },
    async getAsset(value){
      symbol(value);
      const asset=await request(`/v2/assets/${encodeURIComponent(value)}`);
      responseCheck(object(asset)&&asset.symbol===value&&text(asset.status)&&typeof asset.tradable==='boolean'&&text(asset.class??asset.asset_class));
      return asset;
    },
    async getLatestQuotes(symbols,{feed='iex'}={}){
      if(!Array.isArray(symbols)||symbols.length<1||symbols.length>100||new Set(symbols).size!==symbols.length||!['iex','sip'].includes(feed))throw invalid();
      symbols.forEach(symbol);
      const query=new URLSearchParams({symbols:symbols.join(','),feed});
      const value=await request(`/v2/stocks/quotes/latest?${query}`,{data:true});
      responseCheck(object(value)&&object(value.quotes));
      for(const item of symbols){const quote=value.quotes[item];responseCheck(object(quote)&&decimal(quote.bp)&&Number(quote.bp)>=0&&decimal(quote.ap)&&Number(quote.ap)>=0&&instant(quote.t));}
      return Object.fromEntries(symbols.map(item=>[item,value.quotes[item]]));
    },
    async getOrderByClientId(value,{nested=false}={}){
      clientId(value);
      if(typeof nested!=='boolean')throw invalid('INVALID_REQUEST');
      // A one-cancels-other exit keeps its fill on whichever leg executed, so a
      // nested read is the only way to see that the stop leg sold the shares.
      const query=new URLSearchParams({client_order_id:value});
      if(nested)query.set('nested','true');
      const result=await request(`/v2/orders:by_client_order_id?${query}`,{allowMissing:true});
      if(result===null)return null;
      orderResponse(result);responseCheck(result.client_order_id===value);
      if(result.legs!==undefined&&result.legs!==null){
        responseCheck(Array.isArray(result.legs)&&result.legs.length<=4);
        for(const leg of result.legs)orderResponse(leg);
      }
      return result;
    },
    async snapshot(value){
      symbol(value);const started=now();
      if(!Number.isSafeInteger(started)||started<0)throw invalid();
      const [account,clock,positions,orders,asset,quotes]=await Promise.all([
        client.getAccount(),client.getClock(),client.getPositions(),client.getOrders(),client.getAsset(value),client.getLatestQuotes([value])
      ]);
      return {capturedAt:new Date(started).toISOString(),mode,account,clock,positions,orders,
        asset:{...asset,asset_class:asset.class??asset.asset_class},quote:quotes[value]};
    },
    async submitLimitOrder(input){
      if(mode==='live'&&!allowLiveSubmission)throw new AlpacaError('LIVE_EXECUTION_DISABLED',{outcome:'NOT_SUBMITTED'});
      const body=limitOrder(input);
      const result=await request('/v2/orders',{body});
      return orderResponse(result,true,body);
    },
    async submitProtectiveStop(input){
      if(mode==='live'&&!allowLiveSubmission)throw new AlpacaError('LIVE_EXECUTION_DISABLED',{outcome:'NOT_SUBMITTED'});
      const body=protectiveStop(input),result=orderResponse(await request('/v2/orders',{body}),true);
      responseCheck(result.client_order_id===body.client_order_id&&result.symbol===body.symbol&&result.side===body.side&&
        sameDecimal(result.qty,body.qty)&&sameDecimal(result.stop_price,body.stop_price)&&result.type==='stop'&&
        result.time_in_force==='gtc'&&result.extended_hours===false,true);
      return result;
    },
    async submitProtectiveExit(input){
      if(mode==='live'&&!allowLiveSubmission)throw new AlpacaError('LIVE_EXECUTION_DISABLED',{outcome:'NOT_SUBMITTED'});
      const body=protectiveExit(input),result=orderResponse(await request('/v2/orders',{body}),true);
      responseCheck(result.client_order_id===body.client_order_id&&result.symbol===body.symbol&&result.side==='sell'&&
        sameDecimal(result.qty,body.qty)&&result.type==='limit'&&result.time_in_force==='gtc'&&
        result.order_class==='oco'&&sameDecimal(result.limit_price,body.take_profit.limit_price),true);
      return result;
    },
    async cancelOrder(id){
      if(mode==='live'&&!allowLiveSubmission)throw new AlpacaError('LIVE_EXECUTION_DISABLED',{outcome:'NOT_SUBMITTED'});
      if(typeof id!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(id))throw invalid('INVALID_ORDER');
      return request(`/v2/orders/${encodeURIComponent(id)}`,{method:'DELETE'});
    },
    async submitPaperOrder(input){
      if(mode!=='paper')throw new AlpacaError('LIVE_EXECUTION_DISABLED',{outcome:'NOT_SUBMITTED'});
      const keys=['clientOrderId','symbol','side','qty','limitPrice'];
      if(!object(input)||keys.some(key=>!own(input,key))||Object.keys(input).some(key=>!keys.includes(key)))throw invalid('INVALID_ORDER');
      return client.submitLimitOrder({client_order_id:input.clientOrderId,symbol:input.symbol,side:input.side,qty:input.qty,
        limit_price:input.limitPrice,type:'limit',time_in_force:'day',extended_hours:false});
    }
  };
  return Object.freeze(client);
}
