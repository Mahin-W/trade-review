import test from 'node:test';
import assert from 'node:assert/strict';
import {mountExpandedChart,sinceExtremes,chartOptions,spreadTags} from '../public/expanded-chart.js';
import {readHoldingOpened} from '../src/holding-opened.mjs';

const day=n=>`2026-12-${String(n).padStart(2,'0')}T05:00:00.000Z`;
const bar=(n,close,low=close-1,high=close+1)=>({timestamp:day(n),price:close,ohlc:{open:close,high,low,close,volume:100}});
const points=[bar(1,90,80,95),bar(2,100,96,104),bar(3,120,110,130),bar(4,110,105,112)];
const holding=(changes={})=>({side:'long',entry:105,current:110,pl:50,plPercent:4.76,openedAt:'2026-12-02T15:00:00.000Z',since:null,...changes});

// A chart whose coordinates are easy to read back: bars 100px apart, and
// price p at y = 300 - p on a plot 300 wide and 300 tall.
function fixture({percentBase=null}={}){
 class Element{
  constructor(tag){this.tagName=tag;this.children=[];this.listeners=new Map();this.attributes={};this.style={};this.isConnected=true;this.className='';}
  append(...items){this.children.push(...items);}
  replaceChildren(...items){this.children=items;}
  setAttribute(name,value){this.attributes[name]=String(value).trim()!==''&&Number.isFinite(Number(value))?Number(value):value;}
  addEventListener(name,fn){this.listeners.set(name,fn);}
  removeEventListener(name){this.listeners.delete(name);}
 }
 const document={createElement:tag=>new Element(tag),createElementNS:(_ns,tag)=>new Element(tag)},host=new Element('div'),series=[],ranges=[];
 // On a percent scale the coordinate depends on the series base, as in the library.
 const toY=value=>percentBase?150-(value/percentBase-1)*500:300-value;
 let times=[],created;
 const chart={priceScale:()=>({applyOptions(){},width:()=>68}),paneSize:()=>({width:300,height:300}),
  addSeries(type,options){const s={type,options,setData(data){this.data=data;if(type==='line'&&!times.length)times=data.map(p=>p.time);},applyOptions(o){Object.assign(this.options,o);},priceToCoordinate:toY};series.push(s);return s;},
  timeScale:()=>({fitContent(){},getVisibleLogicalRange:()=>({from:0,to:3}),setVisibleLogicalRange:r=>ranges.push(r),width:()=>300,timeToCoordinate:t=>times.indexOf(t)*100}),
  subscribeCrosshairMove(){},unsubscribeCrosshairMove(){},setCrosshairPosition(){},panes:()=>[{},{setHeight(){}}],remove(){}};
 const library={createChart:(_el,options)=>{created=options;return chart;},LineSeries:'line',CandlestickSeries:'candles',HistogramSeries:'volume'};
 const all=el=>[el,...el.children.flatMap(all)];
 const find=name=>all(host).filter(n=>String(n.attributes.class??'').split(' ').includes(name));
 const button=kind=>all(host).find(n=>String(n.className).includes(`holding-extreme-${kind}`)&&n.tagName==='button');
 const info=()=>all(host).find(n=>n.className==='holding-extreme-info');
 const mount=(overrides={})=>mountExpandedChart(host,{row:{symbol:'TEST',points},range:'1M',type:'line',holding:holding(),...overrides},{document,loadLibrary:async()=>library,frame:fn=>fn()});
 return{host,series,ranges,find,button,info,mount,all:()=>all(host),get options(){return created;}};
}

test('purchase line and tag appear when a price is known and are omitted when it is not',async()=>{
 const f=fixture();await f.mount();
 assert.equal(f.find('holding-entry-line')[0].attributes.y1,195);
 assert.equal(f.find('holding-tag-entry')[0].textContent,'$105.00');
 assert.equal(f.find('holding-tag-now')[0].textContent,'$110.00');
 const none=fixture();await none.mount({holding:holding({entry:null})});
 assert.equal(none.find('holding-entry-line').length,0);assert.equal(none.find('holding-tag-entry').length,0);
 assert.equal(none.find('holding-tint').length,0);assert.equal(none.find('holding-now-line').length,1);
});

test('the now line, gain badge and tint are coloured by profit, not by above or below, for shorts too',async()=>{
 const up=fixture();await up.mount();
 assert.equal(up.find('holding-now-line')[0].attributes.stroke,'#4ade9b');
 assert.equal(up.find('holding-gain')[0].textContent,'+$50.00 · +4.76%');
 assert.equal(up.find('holding-tint-above')[0].attributes.fill,'#4ade9b');
 // A short with the price above where it was sold is losing.
 const short=fixture();await short.mount({holding:holding({side:'short',pl:-50,plPercent:-4.76})});
 assert.equal(short.find('holding-now-line')[0].attributes.stroke,'#ff9478');
 assert.equal(short.find('holding-gain')[0].textContent,'\u2212$50.00 · \u22124.76%');
 assert.equal(short.find('holding-tint-above')[0].attributes.fill,'#ff9478');
 assert.equal(short.find('holding-tint-below')[0].attributes.fill,'#4ade9b');
 assert.match(short.find('holding-buy-tag')[0].textContent,/^Shorted /);
});

test('the buy date is a vertical line in view and an edge tag when it predates the chart',async()=>{
 const inside=fixture();await inside.mount();
 assert.equal(inside.find('holding-buy-line')[0].attributes.x1,100);
 assert.equal(inside.find('holding-buy-tag')[0].textContent,'Bought Dec 2');
 assert.equal(inside.find('holding-entry-line')[0].attributes.x1,100,'the purchase line starts at the buy');
 const older=fixture();await older.mount({holding:holding({openedAt:'2026-06-04T15:00:00.000Z'})});
 assert.equal(older.find('holding-buy-line').length,0);
 assert.equal(older.find('holding-buy-tag')[0].textContent,'\u2190 Bought Jun 4');
 assert.equal(older.find('holding-entry-line')[0].attributes.x1,0);
 // Unknown date: no vertical line and no tag, tint from the chart start.
 const unknown=fixture();await unknown.mount({holding:holding({openedAt:null})});
 assert.equal(unknown.find('holding-buy-line').length+unknown.find('holding-buy-tag').length,0);
 assert.match(unknown.find('holding-tint-above')[0].attributes.d,/^M0,/);
});

test('high and low are measured from the purchase, by wick for candles and close for the line',()=>{
 const observations=points.map(p=>({time:Date.parse(p.timestamp)/1000,price:p.price,ohlc:p.ohlc}));
 const line=sinceExtremes(observations,holding(),'line',false),candles=sinceExtremes(observations,holding(),'candles',false);
 // Dec 1 traded 80 to 95, before the purchase, and must not count.
 assert.equal(line.low.price,100);assert.equal(line.high.price,120);
 assert.equal(candles.high.price,130);assert.equal(candles.low.price,105,'the purchase bar wick may predate the purchase');
 // The server's figures cover the holding period the chart cannot see.
 const older=holding({openedAt:'2026-06-04T15:00:00.000Z',since:{highClose:{price:150,timestamp:'2026-07-01T04:00:00.000Z',daily:true},lowClose:{price:95,timestamp:day(2),daily:true}}});
 const found=sinceExtremes(observations,older,'line',false);
 assert.equal(found.high.index,-1,'a high outside the view is not drawn');assert.equal(found.low.price,95);
 assert.equal(sinceExtremes(observations,holding({openedAt:'2026-06-04T15:00:00.000Z'}),'line',false).high,null,'no claim without the whole period');
 assert.equal(sinceExtremes(observations,holding({openedAt:undefined}),'line',false).high,null,'nor while loading');
});

test('the info box stays hidden until a marker is tapped, toggles, and follows candle mode',async()=>{
 const f=fixture(),picked=[];await f.mount({onSelect:kind=>picked.push(kind)});
 assert.equal(f.info().hidden,true);assert.equal(f.info().textContent,'');
 const high=f.button('high');
 assert.equal(high.hidden,false);assert.equal(high.type,'button');assert.match(high.attributes['aria-label'],/Highest since you bought/);
 high.listeners.get('click')();
 assert.equal(f.info().hidden,false);
 assert.equal(f.info().textContent,'Highest since you bought: $120.00 on Dec 3 · +14.29% vs purchase · now \u22128.33% from it');
 high.listeners.get('click')();assert.equal(f.info().hidden,true);assert.deepEqual(picked,['high',null]);
 high.listeners.get('click')();
 f.all().find(n=>n.textContent==='Candles').listeners.get('click')();
 assert.match(f.info().textContent,/\$130\.00/);
 assert.equal(f.find('holding-entry-line').length,1,'overlays survive the switch to candles');
 // The line ends on the price scale; a candle keeps its half slot.
 assert.deepEqual(f.ranges.at(-1),{from:0,to:3});
 assert.deepEqual(f.ranges[0],{from:.5,to:2.5});
 assert.equal(chartOptions('1M').timeScale.rightOffset,0);
});

test('all four layer combinations: overlay on or off, with and without the index',async()=>{
 const spy=[{symbol:'SPY',label:'S&P 500',color:'#8ab4f8',points:points.map(p=>({timestamp:p.timestamp,price:p.price*6}))}];
 for(const priceChange of [true,false])for(const index of [true,false]){
  const f=fixture({percentBase:index?90:null});
  await f.mount({holding:priceChange?holding():null,benchmarks:index?spy:[]});
  const name=`priceChange=${priceChange} spy=${index}`;
  assert.equal(f.series.length,index?4:3,name);
  for(const part of ['holding-entry-line','holding-now-line','holding-tag-entry','holding-gain','holding-buy-line'])assert.equal(f.find(part).length,priceChange?1:0,`${name} ${part}`);
  assert.equal(Boolean(f.button('high')),priceChange,name);assert.equal(Boolean(f.info()),priceChange,name);
  // Levels are placed by the series itself, so a percent scale moves them correctly.
  if(priceChange)assert.equal(f.find('holding-entry-line')[0].attributes.y1,index?150-(105/90-1)*500:195,name);
  if(priceChange)assert.equal(f.find('holding-tag-entry')[0].textContent,'$105.00',name);
 }
});

test('a level outside the price range is pinned with a sparser dash, and close tags are spread',async()=>{
 const f=fixture();await f.mount({holding:holding({entry:900})});
 const line=f.find('holding-entry-line')[0];assert.equal(line.attributes.y1,1);assert.equal(line.attributes['stroke-dasharray'],'2 6');
 const [a,b]=spreadTags(100,101,19,9,290);assert.ok(Math.abs(a-b)>=19&&a<b);
});

test('mounted chart pushes new marks in without rebuilding',async()=>{
 const f=fixture(),view=await f.mount();
 view.update(holding({current:90,pl:-150,plPercent:-14.29}));
 assert.equal(f.find('holding-tag-now')[0].textContent,'$90.00');assert.equal(f.find('holding-now-line')[0].attributes.stroke,'#ff9478');
});

const env={ALPACA_READ_MODE:'live',ALPACA_READ_KEY:'key',ALPACA_READ_SECRET:'secret',ALPACA_EXPECTED_ACCOUNT_ID:'acct'};
let id=0;
const fill=(side,qty,price,at,symbol='AAPL')=>({id:`fill-${++id}`,symbol,side,qty:String(qty),price:String(price),transaction_time:at});
async function opened(qty,fills){
 const methods=[];
 const fetchImpl=async(url,options)=>{
  methods.push(options.method);const at=new URL(url);
  const body=at.pathname==='/v2/account'?{id:'acct'}:at.pathname==='/v2/positions'?[{symbol:'AAPL',qty:String(qty)}]:at.pathname==='/v2/account/activities/FILL'?fills
   :{bars:{AAPL:[{t:at.searchParams.get('timeframe')==='1Day'?'2026-12-10T05:00:00Z':at.searchParams.get('start'),o:100,h:140,l:90,c:120,v:1}]},next_page_token:null};
  return new Response(JSON.stringify(body),{headers:{'content-type':'application/json'}});
 };
 const result=await readHoldingOpened(env,{symbol:'AAPL',owner:'owner'},{fetchImpl,now:()=>Date.parse('2026-12-23T20:00:00Z')});
 assert.ok(methods.every(m=>m==='GET'),'read-only');
 return result;
}

test('a long is measured from its dearest buy since it was last flat',async()=>{
 const result=await opened(15,[ // newest first, as Alpaca returns them
  fill('sell',5,130,'2026-12-12T15:00:00Z'),
  fill('buy',5,110,'2026-12-09T15:00:00Z'),
  fill('buy',10,125.5,'2026-12-04T15:00:00Z'),
  fill('buy',5,101,'2026-12-02T15:00:00Z'),
  fill('sell',8,90,'2026-11-20T15:00:00Z'),
  fill('buy',8,999,'2026-11-10T15:00:00Z')]);
 assert.equal(result.lotPrice,125.5);assert.equal(result.openedAt,'2026-12-04T15:00:00.000Z');
 assert.equal(result.since.high.price,140);assert.equal(result.since.lowClose.price,120);
});

test('a short is measured from its cheapest short sale',async()=>{
 const result=await opened(-7,[
  fill('buy',3,70,'2026-12-10T15:00:00Z'),
  fill('sell_short',6,88,'2026-12-08T15:00:00Z'),
  fill('sell_short',4,80,'2026-12-03T15:00:00Z')]);
 assert.equal(result.lotPrice,80);assert.equal(result.openedAt,'2026-12-03T15:00:00.000Z');
});

test('fills that cannot account for the holding yield no lot, so the average stands in',async()=>{
 for(const fills of [[],[fill('buy',5,100,'2026-12-09T15:00:00Z')],[fill('buy',20,100,'2026-12-09T15:00:00Z','MSFT')]]){
  const result=await opened(20,fills);
  assert.equal(result.lotPrice,null);assert.equal(result.openedAt,null);assert.equal(result.since,null);
 }
});
