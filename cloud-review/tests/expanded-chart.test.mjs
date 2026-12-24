import test from 'node:test';
import assert from 'node:assert/strict';
import {benchmarkLines,chartObservations,chartOptions,formatChartTime,mountExpandedChart} from '../public/expanded-chart.js';

const points=[
 {timestamp:'2026-11-17T14:30:00Z',price:102,ohlc:{open:100,high:103,low:99,close:102,volume:1200}},
 {timestamp:'2026-11-17T14:35:00Z',price:101,ohlc:{open:102,high:102.5,low:100,close:101,volume:800}}
];

test('expanded chart preserves actual OHLCV and leaves missing observations as gaps',()=>{
 const data=chartObservations(points);
 assert.equal(data.line[0].time,Date.parse(points[0].timestamp)/1000);
 assert.deepEqual(data.candles[0],{time:data.line[0].time,open:100,high:103,low:99,close:102});
 assert.equal(data.volume[0].value,1200);assert.equal(data.volume[1].color,'#f17c78');
 assert.equal(data.candleCount,2);assert.equal(data.volumeCount,2);
 const missing=chartObservations([{...points[0],ohlc:null},{...points[1],ohlc:{...points[1].ohlc,volume:null}}]);
 assert.deepEqual(missing.candles[0],{time:data.line[0].time});assert.deepEqual(missing.volume[0],{time:data.line[0].time});
 assert.deepEqual(missing.volume[1],{time:data.line[1].time});assert.equal(missing.candleCount,1);assert.equal(missing.volumeCount,0);
});

test('expanded chart rejects malformed prices, duplicates and inconsistent OHLC instead of fabricating candles',()=>{
 for(const rows of [[points[0],points[0]],[points[1],points[0]],[{...points[0],price:0}],[{...points[0],ohlc:{...points[0].ohlc,close:101}}],[{...points[0],ohlc:{...points[0].ohlc,low:103}}],[{...points[0],ohlc:{...points[0].ohlc,volume:-1}}]])assert.throws(()=>chartObservations(rows));
});

test('chart uses dark styling and New York date/time axes across daylight saving changes',()=>{
 const options=chartOptions('1D');
 assert.equal(options.layout.background.color,'#101318');assert.equal(options.rightPriceScale.visible,true);assert.equal(options.timeScale.timeVisible,true);
 assert.match(formatChartTime(Date.parse('2026-11-17T14:30:00Z')/1000),/09:30/);
 assert.match(formatChartTime(Date.parse('2026-07-17T13:30:00Z')/1000),/09:30/);
 assert.equal(chartOptions('1Y').timeScale.timeVisible,false);
});

function fixture(){
 class Element{
  constructor(tag){this.tagName=tag;this.children=[];this.listeners=new Map();this.attributes={};this.isConnected=true;}
  append(...items){this.children.push(...items);}
  replaceChildren(...items){this.children=items;}
  setAttribute(name,value){this.attributes[name]=value;}
  addEventListener(name,fn){this.listeners.set(name,fn);}
  removeEventListener(name){this.listeners.delete(name);}
  getBoundingClientRect(){return{width:720,height:400};}
 }
 const document={createElement:tag=>new Element(tag)},host=new Element('div'),calls=[],series=[];
 let crosshair,removed=0;
 let priceScaleOptions=null;
 const chart={priceScale:()=>({applyOptions:o=>{priceScaleOptions=o;}}),addSeries(type,options,pane){const s={type,options,pane,setData(data){this.data=data;},applyOptions(options){Object.assign(this.options,options);}};series.push(s);return s;},
  timeScale:()=>({fitContent:()=>calls.push('fit'),getVisibleLogicalRange:()=>({from:0,to:10}),setVisibleLogicalRange:value=>calls.push(value)}),
  subscribeCrosshairMove(fn){crosshair=fn;},unsubscribeCrosshairMove(fn){assert.equal(fn,crosshair);calls.push('unsubscribe');},
  setCrosshairPosition:()=>{},panes:()=>[{},{setHeight:()=>{}}],remove(){removed++;}};
 const library={createChart:()=>chart,LineSeries:'line',CandlestickSeries:'candles',HistogramSeries:'volume'};
 return{document,host,library,series,calls,get removed(){return removed;},get priceScaleOptions(){return priceScaleOptions;},crosshair:p=>crosshair(p)};
}

test('mounted expanded chart toggles real series, exposes inspection and disposes once',async()=>{
 const f=fixture(),choice=[];const view=await mountExpandedChart(f.host,{row:{symbol:'TEST',points},range:'1D',type:'line',onTypeChange:value=>choice.push(value),isCurrent:()=>true},{document:f.document,loadLibrary:async()=>f.library});
 const all=el=>[el,...el.children.flatMap(all)],nodes=all(f.host),candles=nodes.find(n=>n.textContent==='Candles');
 candles.listeners.get('click')();assert.equal(f.series[1].options.visible,true);assert.equal(f.series[0].options.visible,false);assert.deepEqual(choice,['candles']);
 const slider=nodes.find(n=>n.attributes['aria-label']==='Inspect stock chart');slider.value='0';slider.listeners.get('input')();
 assert.ok(nodes.some(n=>n.textContent?.includes('O 100.00')));assert.ok(nodes.some(n=>n.textContent?.includes('V 1,200')));
 view.dispose();view.dispose();assert.equal(f.removed,1);assert.ok(f.calls.includes('unsubscribe'));
});

test('late library load cannot render into a collapsed or replaced chart',async()=>{
 const f=fixture();let active=true,resolve;const pending=mountExpandedChart(f.host,{row:{symbol:'TEST',points},range:'1D',isCurrent:()=>active},{document:f.document,loadLibrary:()=>new Promise(r=>{resolve=r;})});
 active=false;resolve(f.library);assert.equal(await pending,null);assert.equal(f.host.children.length,0);assert.equal(f.series.length,0);
});

test('index overlays are drawn as thin proxy lines on a percentage scale',async()=>{
 const f=fixture();
 const spy=[{timestamp:'2026-11-17T14:30:00Z',price:600},{timestamp:'2026-11-17T14:35:00Z',price:606}];
 const view=await mountExpandedChart(f.host,{row:{symbol:'TEST',points},range:'1D',benchmarks:[{symbol:'SPY',label:'S&P 500',color:'#8ab4f8',points:spy}],isCurrent:()=>true},{document:f.document,loadLibrary:async()=>f.library});
 // Price, candles, volume, then one overlay line.
 const overlay=f.series.at(-1);
 assert.equal(overlay.type,'line');assert.equal(overlay.options.color,'#8ab4f8');assert.equal(overlay.options.lineWidth,1);
 assert.equal(overlay.options.lastValueVisible,false);
 // Both series are percent change from the start of the range, a base that older bars cannot move.
 assert.deepEqual(overlay.data.map(p=>[p.time,Number(p.value.toFixed(4))]),spy.map((p,i)=>[Date.parse(p.timestamp)/1000,i]));
 assert.deepEqual(f.series[0].data.map(p=>Number(p.value.toFixed(4))),[0,Number(((101/102-1)*100).toFixed(4))]);
 // A share price and an index level are only comparable as percentages.
 assert.equal(f.priceScaleOptions,null,'the library rebasing mode is not used');
 assert.equal(overlay.options.priceFormat.formatter(1),'1.00%');
 view.dispose();
});
test('a benchmark with too few or malformed observations is dropped, not plotted',async()=>{
 assert.deepEqual(benchmarkLines([{symbol:'SPY',color:'#fff',points:[{timestamp:'2026-11-17T14:30:00Z',price:600}]}]),[]);
 assert.deepEqual(benchmarkLines(undefined),[]);
 assert.throws(()=>benchmarkLines([{symbol:'SPY',color:'#fff',points:[{timestamp:'2026-11-17T14:30:00Z',price:600},{timestamp:'2026-11-17T14:30:00Z',price:601}]}]));
 assert.throws(()=>benchmarkLines([{symbol:'SPY',color:'#fff',points:[{timestamp:'2026-11-17T14:30:00Z',price:0},{timestamp:'2026-11-17T14:35:00Z',price:601}]}]));
});
