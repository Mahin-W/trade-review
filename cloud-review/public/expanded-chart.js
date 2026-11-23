// Expanded holdings only. The chart consumes verified, bounded observations;
// no order API, external data request or synthetic candle generation exists here.
const COLORS={background:'#101318',text:'#cbd2dd',grid:'#292e37',line:'#8ab4f8',up:'#82c69a',down:'#f17c78'};
const finite=value=>typeof value==='number'&&Number.isFinite(value);
const price=value=>finite(value)&&value>0&&value<=1e12;
const dollars=value=>Number(value).toLocaleString(undefined,{minimumFractionDigits:2,maximumFractionDigits:4});
const timeFormat=new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',year:'numeric',month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',hourCycle:'h23',timeZoneName:'short'});
const tickFormats={
 year:new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',year:'numeric'}),
 month:new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',month:'short',year:'2-digit'}),
 day:new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',month:'short',day:'numeric'}),
 time:new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',hour:'2-digit',minute:'2-digit',hourCycle:'h23'})
};
export function formatChartTime(time){return finite(time)?timeFormat.format(time*1000):'Time unavailable';}
export function chartObservations(points){
 if(!Array.isArray(points)||points.length>250)throw new Error('Chart observations unavailable.');
 let previous=-Infinity,candleCount=0,volumeCount=0;
 const line=[],candles=[],volume=[],observations=[];
 for(const point of points){
  const at=Date.parse(point?.timestamp),time=at/1000,bar=point?.ohlc;
  if(!Number.isSafeInteger(at)||at<=previous||!price(point?.price))throw new Error('Chart observations unavailable.');
  previous=at;line.push({time,value:point.price});
  if(bar!==null&&bar!==undefined){
   if(![bar.open,bar.high,bar.low,bar.close].every(price)||bar.close!==point.price||bar.low>Math.min(bar.open,bar.close)||bar.high<Math.max(bar.open,bar.close)||bar.low>bar.high||!(bar.volume===null||finite(bar.volume)&&bar.volume>=0&&bar.volume<=1e15))throw new Error('Chart candles unavailable.');
   candles.push({time,open:bar.open,high:bar.high,low:bar.low,close:bar.close});candleCount++;
   if(bar.volume!==null){volume.push({time,value:bar.volume,color:bar.close>=bar.open?COLORS.up:COLORS.down});volumeCount++;}
   else volume.push({time});
  }else{candles.push({time});volume.push({time});}
  observations.push({time,price:point.price,ohlc:bar??null});
 }
 return{line,candles,volume,observations,candleCount,volumeCount};
}
export function chartOptions(range){
 return{autoSize:true,layout:{background:{type:'solid',color:COLORS.background},textColor:COLORS.text,fontFamily:'-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',fontSize:11,attributionLogo:true},
  grid:{vertLines:{color:COLORS.grid,style:1},horzLines:{color:COLORS.grid,style:1}},
  rightPriceScale:{visible:true,borderColor:'#3a404c',minimumWidth:68,autoScale:true},leftPriceScale:{visible:false},
  timeScale:{borderColor:'#3a404c',timeVisible:['1H','1D','1W'].includes(range),secondsVisible:false,rightOffset:2,minBarSpacing:2,tickMarkFormatter:(time,type)=>finite(time)?(type===0?tickFormats.year:type===1?tickFormats.month:type===2?tickFormats.day:tickFormats.time).format(time*1000):''},
  localization:{locale:'en-US',timeFormatter:formatChartTime},
  crosshair:{mode:0,vertLine:{color:'#8993a5',labelBackgroundColor:'#303846'},horzLine:{color:'#8993a5',labelBackgroundColor:'#303846'}},
  handleScroll:{mouseWheel:true,pressedMouseMove:true,horzTouchDrag:true,vertTouchDrag:false},
  handleScale:{axisPressedMouseMove:true,mouseWheel:true,pinch:true},kineticScroll:{touch:true,mouse:false}};
}
const loadLibrary=()=>import('./vendor/charts.js');

// Benchmark overlays are ETF proxies for the major indexes. When any are shown
// the right scale switches to percentage, because an index level and a single
// share price are not comparable in dollars.
export function benchmarkLines(benchmarks){
 if(!Array.isArray(benchmarks))return [];
 return benchmarks.filter(b=>b&&typeof b.symbol==='string'&&typeof b.color==='string'&&Array.isArray(b.points)&&b.points.length>=2)
  .map(b=>{
   const data=[];let previous=-Infinity;
   for(const point of b.points){
    const at=Date.parse(point?.timestamp);
    if(!Number.isSafeInteger(at)||at<=previous||!price(point?.price))throw new Error('Benchmark observations unavailable.');
    previous=at;data.push({time:at/1000,value:point.price});
   }
   return {symbol:b.symbol,label:b.label??b.symbol,color:b.color,data};
  });
}
export async function mountExpandedChart(host,{row,range,type='line',benchmarks=[],onTypeChange=()=>{},isCurrent=()=>true},{document:doc=globalThis.document,loadLibrary:load=loadLibrary}={}){
 const data=chartObservations(row?.points);
 if(data.line.length<2)throw new Error('At least two chart observations are required.');
 const overlays=benchmarkLines(benchmarks),comparing=overlays.length>0;
 const library=await load();
 if(!isCurrent()||!host.isConnected)return null;
 const element=(tag,className,text)=>{const el=doc.createElement(tag);if(className)el.className=className;if(text!==undefined)el.textContent=text;return el;};
 const root=element('div','expanded-stock-chart'),toolbar=element('div','expanded-chart-toolbar');toolbar.setAttribute('aria-label','Expanded stock chart controls');
 const modes=element('div','expanded-chart-modes');modes.setAttribute('role','group');modes.setAttribute('aria-label','Chart style');
 const lineButton=element('button','','Line'),candleButton=element('button','','Candles');lineButton.type=candleButton.type='button';candleButton.disabled=data.candleCount<2;
 if(candleButton.disabled)candleButton.title='At least two verified OHLC bars are needed for candles.';
 modes.append(lineButton,candleButton);toolbar.append(modes);
 const volumeLabel=element('label','expanded-volume-toggle'),volumeToggle=element('input');volumeToggle.type='checkbox';volumeToggle.checked=data.volumeCount>0;volumeToggle.disabled=!data.volumeCount;volumeToggle.setAttribute('aria-label','Show trading volume');volumeLabel.append(volumeToggle,element('span','','Volume'));toolbar.append(volumeLabel);
 const zoomOut=element('button','','−'),zoomIn=element('button','','+'),reset=element('button','','Reset');
 for(const [button,label]of [[zoomOut,'Zoom out'],[zoomIn,'Zoom in'],[reset,'Reset chart view']]){button.type='button';button.setAttribute('aria-label',label);toolbar.append(button);}
 const heading=element('p','expanded-chart-axis-label',comparing?`${row.symbol} vs index proxies · Percent change · Time in New York`:`${row.symbol} · USD · Time in New York`),readout=element('p','expanded-chart-readout'),canvas=element('div','expanded-chart-canvas');
 canvas.setAttribute('role','img');canvas.setAttribute('aria-label',`${row.symbol} interactive price and volume chart. Price in USD on the right axis; New York time on the bottom axis.`);
 const slider=element('input','expanded-chart-slider');slider.type='range';slider.min='0';slider.max=String(data.observations.length-1);slider.step='1';slider.setAttribute('aria-label','Inspect stock chart');
 const help=element('p','tiny-note expanded-chart-help','Drag to pan; scroll or pinch to zoom. Touch and hold to inspect, or use the slider with arrow keys.');
 const coverage=element('p','tiny-note expanded-chart-coverage',`${data.candleCount}/${data.line.length} bars have verified OHLC; ${data.volumeCount}/${data.line.length} have volume. Missing candles and volume stay gaps. IEX covers one exchange.${comparing?` Overlays: ${overlays.map(o=>`${o.label} (${o.symbol})`).join(', ')} — tradeable ETF proxies, not the indexes themselves.`:''}`);
 const credit=element('a','expanded-chart-attribution','TradingView Lightweight Charts™ · © 2025 TradingView, Inc.');credit.href='https://www.tradingview.com/';credit.target='_blank';credit.rel='noopener noreferrer';
 root.append(toolbar,heading,readout,canvas,slider,help,coverage,credit);host.replaceChildren(root);
 let chart,disposed=false,selectedType=type==='candles'&&data.candleCount>=2?'candles':'line';
 try{chart=library.createChart(canvas,chartOptions(range));}catch(error){host.replaceChildren();throw error;}
 const lines=chart.addSeries(library.LineSeries,{color:COLORS.line,lineWidth:2,priceLineVisible:true,visible:selectedType==='line'});
 const candles=chart.addSeries(library.CandlestickSeries,{upColor:COLORS.up,downColor:COLORS.down,borderVisible:false,wickUpColor:COLORS.up,wickDownColor:COLORS.down,visible:selectedType==='candles'});
 const volume=chart.addSeries(library.HistogramSeries,{priceFormat:{type:'volume'},priceLineVisible:false,lastValueVisible:true,visible:data.volumeCount>0},1);
 lines.setData(data.line);candles.setData(data.candles);volume.setData(data.volume);
 for(const overlay of overlays){
  const series=chart.addSeries(library.LineSeries,{color:overlay.color,lineWidth:1,priceLineVisible:false,lastValueVisible:false,crosshairMarkerVisible:false});
  series.setData(overlay.data);
 }
 // Percentage mode rebases every series to its own first visible observation.
 if(comparing)chart.priceScale?.('right')?.applyOptions?.({mode:2});
 chart.panes()[1]?.setHeight(84);chart.timeScale().fitContent();
 const byTime=new Map(data.observations.map((point,index)=>[point.time,index]));
 const inspect=(index,moveCrosshair=false)=>{
  if(disposed||!isCurrent())return;
  const i=Math.max(0,Math.min(data.observations.length-1,Number.isInteger(index)?index:data.observations.length-1)),point=data.observations[i],bar=point.ohlc;
  const values=bar?`O ${dollars(bar.open)}  H ${dollars(bar.high)}  L ${dollars(bar.low)}  C ${dollars(bar.close)}`:`Close ${dollars(point.price)} · OHLC unavailable`;
  readout.textContent=`${formatChartTime(point.time)} · ${values} · V ${bar?.volume==null?'unavailable':bar.volume.toLocaleString('en-US')}`;
  slider.value=String(i);slider.setAttribute('aria-valuetext',readout.textContent);
  if(moveCrosshair&&(selectedType==='line'||bar))chart.setCrosshairPosition(point.price,point.time,selectedType==='line'?lines:candles);
 };
 const selectMode=(next,notify=true)=>{
  if(disposed||!isCurrent()||next==='candles'&&data.candleCount<2)return;
  selectedType=next;lines.applyOptions({visible:next==='line'});candles.applyOptions({visible:next==='candles'});
  lineButton.setAttribute('aria-pressed',String(next==='line'));candleButton.setAttribute('aria-pressed',String(next==='candles'));if(notify)onTypeChange(next);
 };
 const events=[];const on=(el,event,fn)=>{el.addEventListener(event,fn);events.push([el,event,fn]);};
 on(lineButton,'click',()=>selectMode('line'));on(candleButton,'click',()=>selectMode('candles'));
 on(volumeToggle,'change',()=>{if(!disposed&&isCurrent())volume.applyOptions({visible:volumeToggle.checked});});
 const zoom=factor=>{if(disposed||!isCurrent())return;const scale=chart.timeScale(),visible=scale.getVisibleLogicalRange();if(!visible)return;const middle=(visible.from+visible.to)/2,span=Math.max(3,Math.min(data.line.length*3,(visible.to-visible.from)*factor));scale.setVisibleLogicalRange({from:middle-span/2,to:middle+span/2});};
 on(zoomIn,'click',()=>zoom(.7));on(zoomOut,'click',()=>zoom(1.4));on(reset,'click',()=>{if(!disposed&&isCurrent())chart.timeScale().fitContent();});
 on(slider,'input',()=>inspect(Number(slider.value),true));
 const crosshair=event=>inspect(byTime.get(event.time)??data.observations.length-1);chart.subscribeCrosshairMove(crosshair);
 selectMode(selectedType,false);inspect(data.observations.length-1);
 return{dispose(){if(disposed)return;disposed=true;for(const[el,event,fn]of events)el.removeEventListener(event,fn);chart.unsubscribeCrosshairMove(crosshair);chart.remove();host.replaceChildren();}};
}
