// Dev-only synthetic brokerage for scripts/preview.mjs. The deployed Worker
// never imports this file, it holds no credentials and it opens no socket: it
// answers Alpaca-shaped GETs in-process so the REAL server readers
// (broker-status, position-valuation, closing-valuation, holding-history,
// portfolio-history, holding-details) run their real parsers against invented
// prices. That is the point -- a preview that stubs the server's own output
// proves nothing about the server, only about the fixture.
//
// Writes are refused outright. Nothing here can place, amend or cancel an
// order, and no response advertises an executable quote.
const MINUTE=60_000,DAY=86_400_000;
const fmt=new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
const parts=at=>Object.fromEntries(fmt.formatToParts(at).filter(p=>p.type!=='literal').map(p=>[p.type,p.value]));
const dateOf=at=>{const p=parts(at);return `${p.year}-${p.month}-${p.day}`;};
const shift=(date,n)=>new Date(Date.parse(date+'T12:00:00Z')+n*DAY).toISOString().slice(0,10);
const weekday=date=>![0,6].includes(new Date(date+'T12:00:00Z').getUTCDay());
// Same fixed-point walk the Worker uses: resolve an America/New_York wall time
// to an instant without hard-coding an offset, so DST needs no special case.
function etInstant(date,clock){
  const wall=Date.parse(`${date}T${clock}:00Z`);let at=wall+5*3_600_000;
  for(let i=0;i<3;i++){const p=parts(at);at+=wall-Date.parse(`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}Z`);}
  return at;
}

// Deliberately short, non-key-shaped placeholders. The synthetic broker never
// reads their value, and a repository must not carry strings that look like
// ALPACA_READ_KEY='<32 characters>' -- the credential scan cannot tell those
// apart from a real leak, and it should not have to.
export const READ_KEY='synthetic';
export const READ_SECRET='synthetic';
export const ACCOUNT_ID='preview-synthetic-account';
export const INITIAL_CAPITAL='9000';
// Chosen from LIVE_POLICY.allowedAssets so the real eligibility checks pass.
// Shapes deliberately differ so every holdings badge and filter has a row:
// AAPL fully covered, MSFT part covered, NVDA bare, ORCL reserved and losing.
const BOOK=Object.freeze({
  AAPL:{qty:'12',available:'12',entry:'214.40',last:'232.80',prev:'230.10'},
  MSFT:{qty:'8',available:'8',entry:'402.15',last:'418.60',prev:'421.90'},
  NVDA:{qty:'5',available:'5',entry:'171.05',last:'188.20',prev:'185.40'},
  ORCL:{qty:'3',available:'0',entry:'248.70',last:'223.15',prev:'226.80'},
});
export const PREVIEW_SYMBOLS=Object.freeze(Object.keys(BOOK));
const SERIES=Object.freeze({...Object.fromEntries(Object.entries(BOOK).map(([s,v])=>[s,Number(v.last)])),
  SPY:712.4,QQQ:618.9,DIA:487.2,IWM:252.6});

function money(value,places=2){return (Math.round(value*10**places)/10**places).toFixed(places);}
// A deterministic wiggle, so a reload redraws the same chart and a candle that
// looks wrong can actually be chased down.
const seedOf=symbol=>[...symbol].reduce((n,c)=>(n*31+c.charCodeAt(0))%997,7)/997;
function priceAt(symbol,at){
  const base=SERIES[symbol]??100,seed=seedOf(symbol),phase=at/(6*3_600_000);
  return base*(1+(0.012+0.02*seed)*Math.sin(phase+seed*6.28)+0.006*Math.sin(phase*(3.1+4*seed)));
}
function candle(symbol,at,span){
  const open=priceAt(symbol,at),close=priceAt(symbol,at+span);
  const drift=Math.abs(open)*0.0022*(1+Math.abs(Math.sin(at/MINUTE+symbol.length)));
  return {t:new Date(at).toISOString(),o:Number(money(open,4)),h:Number(money(Math.max(open,close)+drift,4)),
    l:Number(money(Math.min(open,close)-drift,4)),c:Number(money(close,4)),v:Math.round(40_000+30_000*Math.abs(Math.sin(at/MINUTE)))};
}

/** Regular sessions for a date range: weekdays 09:30-16:00 ET, no holidays. */
function sessions(start,end){
  const rows=[];
  for(let date=start;date<=end;date=shift(date,1)) if(weekday(date))
    rows.push({date,open:etInstant(date,'09:30'),close:etInstant(date,'16:00')});
  return rows;
}
const INTRADAY=Object.freeze({'1Min':MINUTE,'5Min':5*MINUTE,'30Min':30*MINUTE,'1H':60*MINUTE});
function grid(timeframe,startMs,endMs,nowMs){
  const from=dateOf(startMs),through=dateOf(endMs),out=[];
  if(Object.hasOwn(INTRADAY,timeframe)){
    const step=INTRADAY[timeframe];
    for(const s of sessions(from,through))
      for(let at=s.open;at+step<=s.close;at+=step) if(at>=startMs&&at<=endMs&&at<=nowMs) out.push([at,step]);
    return out;
  }
  for(let date=from;date<=through;date=shift(date,1)){
    const day=new Date(date+'T12:00:00Z').getUTCDay();
    if(timeframe==='1Day'&&!weekday(date))continue;
    if(timeframe==='1Week'&&day!==1)continue;
    if(timeframe==='1Month'&&date.slice(8)!=='01')continue;
    const at=etInstant(date,'00:00'),span=timeframe==='1Day'?DAY:timeframe==='1Week'?7*DAY:30*DAY;
    if(at>=startMs&&at<=endMs&&at<=nowMs) out.push([at,span]);
  }
  return out;
}

function barsResponse(query,nowMs){
  const symbols=(query.get('symbols')??'').split(',').filter(Boolean);
  const timeframe=query.get('timeframe'),startMs=Date.parse(query.get('start')),endMs=Date.parse(query.get('end'));
  if(!symbols.length||!Number.isFinite(startMs)||!Number.isFinite(endMs))return {bars:null,next_page_token:null};
  const points=grid(timeframe,startMs,endMs,nowMs);
  const ordered=query.get('sort')==='desc'?[...points].reverse():points;
  // One page only: the readers treat a repeated or looping cursor as a fault,
  // and a single complete page is what a healthy provider returns here.
  const budget=Math.floor(2000/symbols.length),bars={};
  for(const symbol of symbols){
    const rows=ordered.slice(0,budget).map(([at,span])=>candle(symbol,at,span));
    if(rows.length)bars[symbol]=rows;
  }
  return {bars:Object.keys(bars).length?bars:null,next_page_token:null};
}

function portfolioHistory(query,nowMs){
  const timeframe=query.get('timeframe'),startMs=Date.parse(query.get('start')),endMs=Date.parse(query.get('end'));
  const points=Number.isFinite(startMs)&&Number.isFinite(endMs)?grid(timeframe,startMs,endMs,nowMs):[];
  const timestamp=[],equity=[],profit_loss=[],profit_loss_pct=[];
  for(const [at] of points){
    // Account equity tracks the book, so the portfolio curve and the holding
    // candles cannot tell contradictory stories on the same screen.
    const value=Object.entries(BOOK).reduce((total,[symbol,row])=>total+Number(row.qty)*priceAt(symbol,at),1180.25);
    timestamp.push(Math.floor(at/1000));equity.push(Number(money(value)));
    profit_loss.push(Number(money(value-Number(INITIAL_CAPITAL))));profit_loss_pct.push(Number((value/Number(INITIAL_CAPITAL)-1).toFixed(6)));
  }
  return {timeframe,timestamp,equity,profit_loss,profit_loss_pct,base_value:Number(INITIAL_CAPITAL),cashflow:{}};
}

function account(nowMs){
  const value=Object.entries(BOOK).reduce((total,[symbol,row])=>total+Number(row.qty)*priceAt(symbol,nowMs),0);
  const cash='1180.25';
  return {id:ACCOUNT_ID,status:'ACTIVE',currency:'USD',cash,equity:money(value+Number(cash)),
    buying_power:cash,non_marginable_buying_power:cash,trading_blocked:false,account_blocked:false,
    trade_suspended_by_user:false,pattern_day_trader:false,daytrade_count:1,created_at:'2026-01-05T14:31:00Z'};
}
function positions(){
  return Object.entries(BOOK).map(([symbol,row])=>{
    const qty=Number(row.qty),last=Number(row.last),entry=Number(row.entry),prev=Number(row.prev);
    return {symbol,asset_class:'us_equity',exchange:symbol==='AAPL'||symbol==='NVDA'?'NASDAQ':'NYSE',
      qty:row.qty,qty_available:row.available,avg_entry_price:money(entry),current_price:money(last),
      market_value:money(qty*last),cost_basis:money(qty*entry),unrealized_pl:money(qty*(last-entry)),
      unrealized_plpc:(last/entry-1).toFixed(6),lastday_price:money(prev),change_today:(last/prev-1).toFixed(6),
      unrealized_intraday_pl:money(qty*(last-prev)),unrealized_intraday_plpc:(last/prev-1).toFixed(6)};
  });
}
// One resting order only. The reviewed protective stops live in the trade-intent
// stub instead: an Alpaca order per stop would add an OPEN_ORDER sell blocker to
// every row and leave the preview with no enabled Sell button to exercise.
function orders(nowMs){
  return [{id:'preview-order-orcl',client_order_id:'preview-orcl-exit',symbol:'ORCL',side:'sell',
    qty:'3',filled_qty:'0',status:'new',type:'limit',time_in_force:'day',limit_price:'228.00',
    extended_hours:false,submitted_at:new Date(nowMs-45*MINUTE).toISOString()}];
}

/**
 * A fetch implementation answering only Alpaca read paths. Any write, unknown
 * path or unexpected origin comes back 403 rather than quietly succeeding.
 */
export function syntheticBroker({now=Date.now}={}){
  return async function fetchImpl(input,init={}){
    const url=new URL(typeof input==='string'?input:input.url);
    const method=(init.method??'GET').toUpperCase(),nowMs=now();
    const deny=(status=403)=>new Response(JSON.stringify({message:'Preview brokerage is read-only.'}),{status,headers:{'Content-Type':'application/json'}});
    if(method!=='GET')return deny();
    if(!['https://api.alpaca.markets','https://data.alpaca.markets'].includes(url.origin))return deny();
    const ok=value=>{const body=JSON.stringify(value);return new Response(body,{status:200,headers:{'Content-Type':'application/json','Content-Length':String(Buffer.byteLength(body))}});};
    const path=url.pathname,query=url.searchParams;
    if(path==='/v2/account')return ok(account(nowMs));
    if(path==='/v2/account/configurations')return ok({no_shorting:true,max_margin_multiplier:'1',fractional_trading:true,suspend_trade:false,closing_transactions_only:false,max_options_trading_level:0});
    if(path==='/v2/clock'){
      const open=sessions(dateOf(nowMs),dateOf(nowMs)).some(s=>s.open<=nowMs&&nowMs<s.close);
      const upcoming=sessions(dateOf(nowMs),shift(dateOf(nowMs),7)).find(s=>s.open>nowMs);
      const current=sessions(dateOf(nowMs),dateOf(nowMs)).find(s=>s.open<=nowMs&&nowMs<s.close);
      return ok({is_open:open,timestamp:new Date(nowMs).toISOString(),
        next_open:new Date(upcoming?.open??nowMs+DAY).toISOString(),
        next_close:new Date(current?.close??upcoming?.close??nowMs+DAY).toISOString()});
    }
    if(path==='/v2/calendar')return ok(sessions(query.get('start'),query.get('end')).map(s=>({date:s.date,open:'09:30',close:'16:00'})));
    if(path==='/v2/positions')return ok(positions());
    if(path==='/v2/orders')return ok(orders(nowMs));
    if(path==='/v2/orders:by_client_order_id')return new Response('{}',{status:404,headers:{'Content-Type':'application/json'}});
    if(path.startsWith('/v2/assets/')){
      const symbol=decodeURIComponent(path.slice('/v2/assets/'.length));
      return ok({symbol,status:'active',tradable:true,class:'us_equity',exchange:'NASDAQ',fractionable:true});
    }
    if(path==='/v2/account/portfolio/history')return ok(portfolioHistory(query,nowMs));
    if(path.startsWith('/v2/account/activities'))return ok([]);
    if(path==='/v2/stocks/bars')return ok(barsResponse(query,nowMs));
    if(path==='/v2/stocks/quotes/latest'){
      const symbols=(query.get('symbols')??'').split(',').filter(Boolean);
      return ok({quotes:Object.fromEntries(symbols.map(symbol=>{
        const mid=priceAt(symbol,nowMs);
        return [symbol,{bp:money(mid*0.999),ap:money(mid*1.001),bs:2,as:2,t:new Date(nowMs-4000).toISOString()}];
      }))});
    }
    if(path==='/v1beta1/news')return ok({news:[],next_page_token:null});
    return deny(404);
  };
}
