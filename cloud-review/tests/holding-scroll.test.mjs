import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {mountExpandedChart,chartOptions} from '../public/expanded-chart.js';
import {readOlderBars} from '../src/holding-history.mjs';

const stamp=day=>new Date(Date.UTC(2026,11,day,5)).toISOString();
const bar=(day,close=100+day)=>({timestamp:stamp(day),price:close,ohlc:{open:close,high:close+1,low:close-1,close,volume:10}});
const days=(from,to)=>Array.from({length:to-from+1},(_,i)=>bar(from+i));

// A chart that remembers its visible range and lays bars 10px apart from it.
function fixture(){
 class Element{
  constructor(tag){this.tagName=tag;this.children=[];this.listeners=new Map();this.attributes={};this.style={};this.isConnected=true;this.className='';}
  append(...items){this.children.push(...items);}
  replaceChildren(...items){this.children=items;}
  setAttribute(name,value){this.attributes[name]=value;}
  addEventListener(name,fn){this.listeners.set(name,fn);}
  removeEventListener(name){this.listeners.delete(name);}
 }
 const document={createElement:tag=>new Element(tag),createElementNS:(_ns,tag)=>new Element(tag)},host=new Element('div'),series=[],watchers=new Set(),timers=new Map(),options=[];
 let range={from:0,to:10},timerId=0,times=[];
 const move=next=>{range=next;for(const fn of [...watchers])fn(range);};
 const chart={priceScale:()=>({applyOptions(){},width:()=>68}),paneSize:()=>({width:300,height:200}),applyOptions(){},
  addSeries(type,o,pane){const s={type,options:o,pane,setData(data){this.data=data;},applyOptions(next){Object.assign(this.options,next);},priceToCoordinate:value=>300-value};series.push(s);return s;},
  timeScale:()=>({fitContent(){},getVisibleLogicalRange:()=>range,setVisibleLogicalRange:move,width:()=>300,applyOptions:o=>options.push(o),
   timeToCoordinate:t=>{times=series[0].data.map(p=>p.time);return (times.indexOf(t)-range.from)*10;},
   subscribeVisibleLogicalRangeChange:fn=>watchers.add(fn),unsubscribeVisibleLogicalRangeChange:fn=>watchers.delete(fn)}),
  subscribeCrosshairMove(){},unsubscribeCrosshairMove(){},setCrosshairPosition(){},panes:()=>[{},{setHeight(){}}],remove(){}};
 const library={createChart:()=>chart,LineSeries:'line',CandlestickSeries:'candles',HistogramSeries:'volume'};
 const all=el=>[el,...el.children.flatMap(all)];
 const find=name=>all(host).filter(n=>String(n.attributes.class??'').split(' ').includes(name));
 const canvas=()=>all(host).find(n=>String(n.className).startsWith('expanded-chart-canvas'));
 const mount=(extra={})=>mountExpandedChart(host,{row:{symbol:'TEST',points:days(10,20)},range:'1M',...extra},
  {document,loadLibrary:async()=>library,frame:fn=>fn(),delay:fn=>{timers.set(++timerId,fn);return timerId;},cancelDelay:id=>timers.delete(id)});
 const tick=async()=>{const due=[...timers.values()];timers.clear();await Promise.all(due.map(fn=>fn()));};
 return{host,series,options,timers,find,mount,tick,move,canvas,get range(){return range;},all:()=>all(host),
  touch:()=>canvas().listeners.get('pointerdown')()};
}
const history=(load,done=false)=>({points:days(10,20),spy:[],done,load});
const holding={side:'long',entry:112,current:120,lots:[{date:stamp(5),qty:1,price:112}],pl:8,openedAt:stamp(5),since:null};

test('nearing the left edge asks once for older bars, debounced, with one request in flight',async()=>{
 const f=fixture();let calls=0,release;
 await f.mount({history:history(()=>{calls++;return new Promise(resolve=>{release=resolve;});})});
 f.move({from:2,to:8});assert.equal(f.timers.size,0,'the opening view does not page');
 f.touch();f.move({from:30,to:40});assert.equal(f.timers.size,0,'far from the edge');
 f.move({from:9,to:19});f.move({from:5,to:15});f.move({from:3,to:13});
 assert.equal(f.timers.size,1,'a gesture is debounced');
 const running=f.tick();assert.equal(calls,1);
 f.move({from:1,to:11});assert.equal(f.timers.size,0,'one in flight');
 release({points:days(5,20),spy:[],done:false});await running;assert.equal(calls,1);
});

test('older bars are prepended without moving what is on screen, and the overlays catch up',async()=>{
 const f=fixture();
 await f.mount({holding,history:history(async()=>({points:days(1,20),spy:[],done:false}))});
 assert.equal(f.find('holding-buy-line').length,0,'bought before the loaded bars');
 f.touch();f.move({from:-2,to:8});
 assert.equal(f.find('holding-entry-line')[0].attributes.x1,'20','nothing is drawn left of the first bar');
 assert.equal(f.find('holding-now-line')[0].attributes.x1,'20');
 const shown=f.series[0].data[0].time;
 await f.tick();
 assert.equal(f.series[0].data.length,20);assert.equal(f.series[1].data.length,20);assert.equal(f.series[2].data.length,20,'volume is prepended too');
 assert.deepEqual(f.range,{from:7,to:17},'the same bars stay on screen');
 assert.equal(f.series[0].data[f.range.from+2].time,shown);
 f.move({from:0,to:10});
 assert.equal(f.find('holding-buy-line')[0].attributes.x1,'40','panning on reaches the buy date, now in the data');
});

test('the comparison keeps the same percent base when older bars arrive',async()=>{
 const f=fixture(),spy=days(1,20).map(p=>({timestamp:p.timestamp,price:p.price*5}));
 await f.mount({benchmarks:[{symbol:'SPY',label:'S&P 500',color:'#f8c76a',points:spy.slice(9)}],history:{points:days(10,20),spy:spy.slice(9),done:false,load:async()=>({points:days(1,20),spy,done:false})}});
 const value=(series,day)=>series.data.find(p=>p.time===Date.parse(stamp(day))/1000).value;
 const [line,,,overlay]=f.series,before=[value(line,15),value(overlay,15)];
 f.touch();f.move({from:1,to:11});await f.tick();
 assert.equal(overlay.data.length,20);assert.deepEqual([value(line,15),value(overlay,15)],before);assert.equal(value(line,10),0);
});

test('the end of history stops the paging and only then fixes the left edge',async()=>{
 const f=fixture();let calls=0;
 await f.mount({history:history(async()=>{calls++;return {points:days(8,20),spy:[],done:true};})});
 assert.equal(f.options.length,0);
 f.touch();f.move({from:1,to:11});await f.tick();
 assert.deepEqual(f.options,[{fixLeftEdge:true}]);
 f.move({from:0,to:10});assert.equal(f.timers.size,0);await f.tick();assert.equal(calls,1);
});

test('a rebuild on fresh data returns the reader to where they had panned',async()=>{
 const f=fixture(),view=await f.mount({history:history(async()=>null,true)});
 assert.equal(view.view(),null,'an untouched chart keeps following the fit');
 f.touch();f.move({from:2.5,to:6.5});const saved=view.view();
 const again=fixture();await again.mount({view:saved,history:history(async()=>null,true)});
 assert.deepEqual(again.range,{from:2.5,to:6.5});
});

test('candle mode draws no line series unless SPY is on, and no logo is drawn',async()=>{
 for(const index of [false,true]){
  const f=fixture();
  await f.mount({type:'candles',holding,benchmarks:index?[{symbol:'SPY',label:'S&P 500',color:'#f8c76a',points:days(10,20)}]:[],history:history(async()=>({points:days(1,20),spy:days(1,20),done:false}))});
  f.touch();f.move({from:1,to:11});await f.tick();
  const lines=f.series.filter(s=>s.type==='line'&&s.options.visible!==false);
  assert.equal(lines.length,index?1:0);if(index)assert.notEqual(lines[0].options.color,'#8ab4f8');
 }
 assert.equal(chartOptions('1D').layout.attributionLogo,false);
 const page=readFileSync(new URL('../public/index.html',import.meta.url),'utf8');
 assert.match(page,/<a href="https:\/\/www\.tradingview\.com\/" target="_blank" rel="noopener noreferrer">Charts by TradingView<\/a>/);
 assert.match(page,/href="\/chart-attribution\.html"/);
});

test('overlay lines and their clip stay inside the price pane',async()=>{
 const f=fixture();await f.mount({holding:{...holding,entry:900,current:5,lots:[{date:stamp(12),qty:1,price:900}],openedAt:stamp(12)}});
 const svgs=f.find('holding-overlay');assert.deepEqual(svgs.map(s=>s.attributes.height),['200','200']);
 const lines=[...f.find('holding-entry-line'),...f.find('holding-now-line'),...f.find('holding-buy-line')];
 assert.equal(lines.length,3);
 for(const line of lines)for(const key of ['y1','y2'])assert.ok(Number(line.attributes[key])>=0&&Number(line.attributes[key])<=200,`${line.attributes.class} ${key}`);
 assert.match(readFileSync(new URL('../public/style.css',import.meta.url),'utf8'),/\.holding-overlay\{position:absolute/);
});

test('older pages are read-only market-data GETs, filtered to regular sessions, and end with the history',async()=>{
 const env={ALPACA_READ_MODE:'live',ALPACA_READ_KEY:'k',ALPACA_READ_SECRET:'s',ALPACA_EXPECTED_ACCOUNT_ID:'a'},seen=[];
 const fetchImpl=async(url,init)=>{
  const at=new URL(url);seen.push([init.method,at.pathname,at.searchParams]);
  const name=at.searchParams.get('symbols'),first=at.searchParams.get('sort')==='desc';
  const row=t=>({t,o:10,h:11,l:9,c:10,v:5});
  const body=at.pathname==='/v2/calendar'?[{date:'2026-12-01',open:'09:30',close:'16:00'}]
   :{bars:{[name]:first?[row('2026-12-01T14:35:00Z'),row('2026-12-01T14:30:00Z'),row('2026-12-01T12:00:00Z')]:[row('2026-12-01T14:30:00Z')]},next_page_token:first?'more':null};
  return new Response(JSON.stringify(body),{headers:{'content-type':'application/json'}});
 };
 const result=await readOlderBars(env,{symbol:'AAPL',owner:'owner',range:'1D',before:'2026-12-02T14:30:00.000Z'},{fetchImpl,now:()=>Date.parse('2026-12-23T20:00:00Z')});
 assert.deepEqual(result.points.map(p=>p.timestamp),['2026-12-01T14:30:00.000Z','2026-12-01T14:35:00.000Z']);
 assert.equal(result.before,'2026-12-01T12:00:00.000Z','the cursor advances past out-of-session bars');assert.equal(result.done,false);assert.equal(result.benchmark.length,1);
 assert.ok(seen.every(([method,path])=>method==='GET'&&['/v2/stocks/bars','/v2/calendar'].includes(path)));
 assert.equal(seen[0][2].get('end'),'2026-12-02T14:29:59.999Z');
 const empty=await readOlderBars(env,{symbol:'AAPL',owner:'owner',range:'1M',before:'2020-01-02T05:00:00.000Z'},{fetchImpl:async()=>new Response(JSON.stringify({bars:null,next_page_token:null})),now:()=>Date.parse('2026-12-23T20:00:00Z')});
 assert.equal(empty.done,true);assert.deepEqual(empty.points,[]);
});
