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
export function chartObservations(points,limit=250){
 if(!Array.isArray(points)||points.length>limit)throw new Error('Chart observations unavailable.');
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
 return{autoSize:true,layout:{background:{type:'solid',color:COLORS.background},textColor:COLORS.text,fontFamily:'-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',fontSize:11,attributionLogo:false},
  grid:{vertLines:{color:COLORS.grid,style:1},horzLines:{color:COLORS.grid,style:1}},
  rightPriceScale:{visible:true,borderColor:'#3a404c',minimumWidth:68,autoScale:true},leftPriceScale:{visible:false},
  timeScale:{borderColor:'#3a404c',timeVisible:['1H','1D','1W'].includes(range),secondsVisible:false,rightOffset:0,minBarSpacing:.5,tickMarkFormatter:(time,type)=>finite(time)?(type===0?tickFormats.year:type===1?tickFormats.month:type===2?tickFormats.day:tickFormats.time).format(time*1000):''},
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
// ---------------------------------------------------------------------------
// Holding overlays: what you paid, what it is worth now, and what happened in
// between. Everything is positioned from the chart's own coordinate functions,
// so it follows pan, zoom, resize, range and style without keeping its own scale.
const PNL={up:'#4ade9b',down:'#ff9478',muted:'#9ba5b4',buy:'#6fa6ff',background:'#101318'};
const SVG_NS='http://www.w3.org/2000/svg';
const zone='America/New_York';
const dayFormat=new Intl.DateTimeFormat('en-US',{timeZone:zone,month:'short',day:'numeric'});
const dayYearFormat=new Intl.DateTimeFormat('en-US',{timeZone:zone,month:'short',day:'numeric',year:'numeric'});
const clockFormat=new Intl.DateTimeFormat('en-US',{timeZone:zone,hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
const dateKey=new Intl.DateTimeFormat('en-CA',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit'});
export function holdingDate(ms,range,now=Date.now()){
 const year=value=>dateKey.format(value).slice(0,4),day=(year(ms)===year(now)?dayFormat:dayYearFormat).format(ms);
 return range==='1H'||range==='1D'?`${day} ${clockFormat.format(ms)}`:day;
}
export function tagPrice(value){return '$'+Number(value).toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:value<1?4:2});}
const signed=(value,text)=>`${value>0?'+':value<0?'\u2212':''}${text}`;
const signedPercent=value=>signed(value,`${Math.abs(value).toFixed(2)}%`);
export function holdingTone(holding){
 const {entry,current,pl,side}=holding;
 const move=finite(pl)?pl:price(entry)&&price(current)?(current-entry)*(side==='short'?-1:1):0;
 return move>0?PNL.up:move<0?PNL.down:PNL.muted;
}
export function gainText(holding){
 const {pl}=holding;
 return finite(pl)?signed(pl,'$'+Math.abs(pl).toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2})):null;
}
// A lot's own result at the current price; inverted for a short.
export function lotChange(lot,holding){
 return price(holding.current)&&price(lot.price)?(holding.current/lot.price-1)*(holding.side==='short'?-100:100):null;
}
// At most six lots are drawn, the largest by shares, numbered in date order.
export function shownLots(lots){
 const valid=(lots??[]).filter(lot=>price(lot?.price));
 const largest=new Set([...valid].sort((a,b)=>(b.qty??0)-(a.qty??0)).slice(0,6));
 return valid.filter(lot=>largest.has(lot));
}
// Index of the bar whose period holds a moment; -1 when it predates every bar.
function barAt(times,seconds){
 let found=-1;for(let i=0;i<times.length&&times[i]<=seconds;i++)found=i;return found;
}
/** Highest and lowest price since the position was opened, in this chart style.
 *  `since` comes from the server and covers the whole holding period; without
 *  it the loaded bars are used only when they reach back to the purchase. */
export function sinceExtremes(observations,holding,mode,intraday){
 // Without a known lot date the whole chart is the period; while the date is
 // still loading there is nothing to claim.
 const whole=holding.openedAt===null,openedMs=whole?-Infinity:Date.parse(holding.openedAt);
 if(Number.isNaN(openedMs)||!observations.length)return {high:null,low:null};
 const opened=openedMs/1000,times=observations.map(o=>o.time),start=whole?0:barAt(times,opened),covered=start>=0;
 const pick=(kind)=>{
  const sign=kind==='high'?1:-1,read=o=>mode==='candles'?o.ohlc?.[kind]:o.price;
  let best=null;const offer=(value,ms,index)=>{if(price(value)&&(!best||value*sign>best.price*sign))best={price:value,at:ms,index};};
  if(covered)observations.forEach((o,i)=>{
   // A candle's wick may predate the purchase inside the purchase bar; its close cannot.
   if(mode==='candles'?o.time>=opened:i>=start)offer(read(o),o.time*1000,i);
  });
  const known=holding.since?.[mode==='candles'?kind:kind+'Close'],knownMs=Date.parse(known?.timestamp);
  if(known&&price(known.price)&&Number.isFinite(knownMs)){
   let index=-1;
   if(known.daily&&intraday){
    const day=dateKey.format(knownMs);
    observations.forEach((o,i)=>{if(dateKey.format(o.time*1000)===day&&(index<0||(read(o)??-Infinity*sign)*sign>(read(observations[index])??-Infinity*sign)*sign))index=i;});
   }else index=barAt(times,knownMs/1000+(known.daily?43200:0));
   offer(known.price,knownMs,index);
  }else if(!whole&&(start<0||(start===0&&times[0]>opened)))return null;
  return best;
 };
 return {high:pick('high'),low:pick('low')};
}
export function extremeText(kind,found,holding,range){
 const verb=holding.side==='short'?'shorted':'bought';
 const parts=[`${kind==='high'?'Highest':'Lowest'} ${holding.openedAt?`since you ${verb}`:'on this chart'}: ${tagPrice(found.price)} on ${holdingDate(found.at,range)}`];
 if(price(holding.current))parts.push(`now ${signedPercent((holding.current/found.price-1)*100)} from it`);
 return parts.join(' · ');
}
// Keep tag centres apart and inside the pane, moving each as little as it can.
export function spreadTags(positions,gap,lo,hi){
 const order=positions.map((at,index)=>({at:Math.max(lo,Math.min(hi,at)),index})).sort((a,b)=>a.at-b.at||a.index-b.index);
 const step=Math.min(gap,(hi-lo)/Math.max(1,order.length-1));
 let floor=lo;for(const item of order){item.at=Math.max(item.at,floor);floor=item.at+step;}
 let ceiling=hi;for(let i=order.length-1;i>=0;i--){order[i].at=Math.min(order[i].at,ceiling);ceiling=order[i].at-step;}
 const out=[];for(const item of order)out[item.index]=item.at;return out;
}
const overlaps=(a,b)=>a.x<b.x+b.w&&b.x<a.x+a.w&&a.y<b.y+b.h&&b.y<a.y+a.h;

function holdingOverlay({doc,chart,library,wrap,info,data,range,symbol,series,mode,holding,selected,onSelect,frame,toScale,blankLabels}){
 const intraday=['1H','1D','1W'].includes(range);
 const svgNode=(tag,attributes={},text)=>{const node=doc.createElementNS?doc.createElementNS(SVG_NS,tag):doc.createElement(tag);for(const [k,v]of Object.entries(attributes))node.setAttribute(k,String(v));if(text!==undefined)node.textContent=text;return node;};
 const under=svgNode('svg',{class:'holding-overlay holding-overlay-under','aria-hidden':'true'}),over=svgNode('svg',{class:'holding-overlay holding-overlay-over'});
 const buttons={};let current=selected??null,found={high:null,low:null},disposed=false,pending=false;
 const clipId=`holding-${String(symbol).replace(/[^A-Za-z0-9]/g,'')}`;
 const say=()=>{
  const value=current&&found[current];
  info.hidden=!value;info.textContent=value?extremeText(current,value,holding,range):'';
  for(const [kind,button]of Object.entries(buttons))button.setAttribute('aria-expanded',String(current===kind&&Boolean(value)));
 };
 for(const kind of ['high','low']){
  const button=doc.createElement('button');button.type='button';button.className=`holding-extreme holding-extreme-${kind}`;button.textContent=kind==='high'?'H':'L';
  button.setAttribute('role','button');button.setAttribute('aria-expanded','false');button.hidden=true;
  button.addEventListener('click',()=>{current=current===kind?null:kind;onSelect(current);say();});
  buttons[kind]=button;
 }
 wrap.append(under,over,buttons.high,buttons.low);
 const toneOf=move=>move>0?PNL.up:move<0?PNL.down:PNL.muted;
 const tagLayout=()=>{
  const height=chart.paneSize(0).height,tags=[];
  const add=(kind,value,note,colour)=>{const at=price(value)?series().priceToCoordinate(toScale(value)):null;if(at!==null)tags.push({kind,value,note,colour,at});};
  for(const lot of shownLots(holding.lots)){const change=lotChange(lot,holding);add('entry',lot.price,change===null?'':signedPercent(change),toneOf(change??0));}
  add('now',holding.current,'now',holdingTone(holding));
  const placed=spreadTags(tags.map(tag=>tag.at),30,15,height-15);
  return tags.map((tag,i)=>({...tag,at:placed[i]}));
 };
 // An axis label that would sit under a tag is left blank, not half covered.
 blankLabels(value=>{const at=series().priceToCoordinate(value);return at!==null&&tagLayout().some(tag=>Math.abs(tag.at-at)<20);});
 const draw=()=>{
  pending=false;if(disposed)return;
  const time=chart.timeScale(),active=series(),plot=time.width(),height=chart.paneSize(0).height,axis=chart.priceScale('right').width();
  const y=value=>active.priceToCoordinate(toScale(value)),x=t=>time.timeToCoordinate(t);
  under.replaceChildren();over.replaceChildren();
  for(const node of [under,over]){node.setAttribute('width',String(plot+axis));node.setAttribute('height',String(height));}
  if(!(plot>0&&height>0))return;
  const {entry,current:now}=holding,tone=holdingTone(holding),observations=data.observations,times=observations.map(o=>o.time);
  const points=observations.map(o=>({x:x(o.time),y:y(o.price),time:o.time})).filter(p=>p.x!==null&&p.y!==null);
  const openedMs=Date.parse(holding.openedAt),opened=Number.isFinite(openedMs),openedIndex=opened?barAt(times,openedMs/1000):-1;
  const openedX=openedIndex>=0?x(times[openedIndex]):null,beforeView=opened&&(openedIndex<0||openedX===null||openedX<-1.5);
  const inView=openedX!==null&&!beforeView&&openedX<=plot+1;
  const level=value=>{const at=price(value)?y(value):null;if(at===null)return null;const off=at<0?'above':at>height?'below':null;return {y:Math.max(1,Math.min(height-1,at)),off};};
  const bought=level(entry),latest=level(now),sign=holding.side==='short'?-1:1;
  const lots=shownLots(holding.lots).map((lot,i)=>{
   const at=level(lot.price),lotMs=Date.parse(lot.date),index=Number.isFinite(lotMs)?barAt(times,lotMs/1000):-1,px=index>=0?x(times[index]):null;
   return {number:i+1,at,x:px,colour:toneOf(price(now)?(now-lot.price)*sign:0)};
  }).filter(lot=>lot.at);
  // Nothing is drawn over the empty space before the first loaded bar.
  const firstX=Math.max(0,x(times[0])??0);
  const clipped=svgNode('g',{'clip-path':`url(#${clipId}-pane)`}),defs=svgNode('defs');under.append(defs,clipped);
  const clip=(id,top,size)=>{const node=svgNode('clipPath',{id});node.append(svgNode('rect',{x:firstX,y:top,width:Math.max(0,plot-firstX),height:Math.max(0,size)}));defs.append(node);};
  clip(`${clipId}-pane`,0,height);
  // Tint from the purchase onward. Unknown date: the whole series. Still loading: none.
  if(bought&&holding.openedAt!==undefined){
   const from=opened?Math.max(0,openedIndex):0,line=points.filter(p=>p.time>=(times[from]??0));
   if(line.length>1){
    const exact=y(entry),short=holding.side==='short';
    const path=`M${line.map(p=>`${p.x},${p.y}`).join('L')}L${line.at(-1).x},${exact}L${line[0].x},${exact}Z`;
    clip(`${clipId}-above`,0,Math.min(height,exact));clip(`${clipId}-below`,Math.max(0,exact),height-Math.max(0,exact));
    for(const [side,fill]of [['above',short?PNL.down:PNL.up],['below',short?PNL.up:PNL.down]]){
     const group=svgNode('g',{'clip-path':`url(#${clipId}-${side})`});group.append(svgNode('path',{d:path,fill,'fill-opacity':.18,class:`holding-tint holding-tint-${side}`}));clipped.append(group);
    }
   }
  }
  for(const lot of lots)clipped.append(svgNode('line',{class:'holding-entry-line',x1:Math.max(firstX,lot.x??0),x2:plot,y1:lot.at.y,y2:lot.at.y,stroke:lot.colour,'stroke-width':1.5,'stroke-dasharray':lot.at.off?'2 6':'6 4'}));
  if(latest)clipped.append(svgNode('line',{class:'holding-now-line',x1:firstX,x2:plot,y1:latest.y,y2:latest.y,stroke:tone,'stroke-width':1.5,...(latest.off?{'stroke-dasharray':'2 6'}:{})}));
  const taken=[];
  if(opened&&(inView||beforeView)){
   const verb=holding.side==='short'?'Shorted':'Bought',label=`${beforeView?'\u2190 ':''}${verb} ${holdingDate(openedMs,range)}`,w=label.length*6+14;
   const left=beforeView?6:Math.max(4,Math.min(plot-w-4,openedX-w/2)),box={x:left,y:5,w,h:19};taken.push(box);
   if(inView){
    clipped.append(svgNode('line',{class:'holding-buy-line',x1:openedX,x2:openedX,y1:24,y2:height,stroke:PNL.buy,'stroke-width':1.5,'stroke-dasharray':'4 4'}));
   }
   over.append(svgNode('rect',{x:box.x,y:box.y,width:w,height:box.h,rx:5,fill:'#17263f',stroke:PNL.buy,'stroke-opacity':.6}),
    svgNode('text',{class:'holding-buy-tag',x:box.x+w/2,y:box.y+13,fill:'#cfe0ff','font-size':11,'text-anchor':'middle'},label));
  }
  // A numbered point marks each dated lot; neighbours step aside vertically.
  if(holding.openedAt)for(const lot of lots){
   if(lot.x===null||lot.x<-1.5||lot.x>plot+1.5||lot.at.off)continue;
   const cx=Math.max(9,Math.min(plot-9,lot.x));let cy=Math.max(9,Math.min(height-9,lot.at.y));
   const box=()=>({x:cx-8,y:cy-8,w:16,h:16});
   for(let tries=0;tries<6&&taken.some(other=>overlaps(box(),other));tries++)cy+=cy<height/2?17:-17;
   taken.push(box());
   over.append(svgNode('circle',{class:'holding-buy-point',cx,cy,r:8,fill:'#17263f',stroke:PNL.buy,'stroke-width':1.5}),
    svgNode('text',{class:'holding-lot-number',x:cx,y:cy+3.5,fill:PNL.buy,'font-size':10,'font-weight':700,'text-anchor':'middle'},String(lot.number)));
  }
  found=sinceExtremes(observations,holding,mode(),intraday);
  for(const kind of ['high','low']){
   const value=found[kind],button=buttons[kind],px=value&&value.index>=0?x(times[value.index]):null,py=value?y(value.price):null;
   const visible=px!==null&&py!==null&&px>=-1.5&&px<=plot+1.5&&py>=-1&&py<=height+1;
   button.hidden=!visible;if(!visible){found[kind]=null;continue;}
   const colour=kind==='high'?PNL.up:PNL.down,cx=Math.max(10,Math.min(plot-10,px));
   let cy=Math.max(10,Math.min(height-10,py+(kind==='high'?-17:17))),bx=cx;
   const box=()=>({x:bx-9,y:cy-9,w:18,h:18});
   for(const other of taken)if(overlaps(box(),other))bx=other.x+other.w+12<=plot-10?other.x+other.w+12:Math.max(10,other.x-12);
   taken.push(box());
   over.append(svgNode('circle',{class:`holding-extreme-dot holding-extreme-dot-${kind}`,cx:Math.max(3,Math.min(plot-3,px)),cy:py,r:3,fill:colour,stroke:PNL.background}));
   button.style.left=`${bx+1}px`;button.style.top=`${cy+1}px`;
   button.setAttribute('aria-label',extremeText(kind,value,holding,range));
  }
  const gain=gainText(holding);
  if(gain){
   const w=gain.length*6.6+18,h=21,low=height-h-6;
   const spots=[{x:8,y:6},{x:8,y:low},{x:8,y:30},{x:8,y:low-25},{x:Math.max(8,plot-w-8),y:6},{x:Math.max(8,plot-w-8),y:low}].map(p=>({...p,w,h}));
   const cost=box=>taken.filter(other=>overlaps(box,other)).length*1000
    +points.filter(p=>p.x>=box.x-4&&p.x<=box.x+w+4&&p.y>=box.y-4&&p.y<=box.y+h+4).length*10
    +(inView&&openedX>=box.x-3&&openedX<=box.x+w+3?100:0)
    +[...lots.map(lot=>lot.at),latest].filter(l=>l&&l.y>=box.y-2&&l.y<=box.y+h+2).length*25;
   const box=spots.reduce((best,spot)=>cost(spot)<cost(best)?spot:best);
   over.append(svgNode('rect',{x:box.x,y:box.y,width:w,height:h,rx:10,fill:PNL.background,'fill-opacity':.9,stroke:tone}),
    svgNode('text',{class:'holding-gain',x:box.x+w/2,y:box.y+14.5,fill:tone,'font-size':11.5,'font-weight':700,'text-anchor':'middle'},gain));
  }
  // Levels come from priceToCoordinate, which converts with the series' own
  // base on a percent scale too, so dollar tags sit correctly there as well.
  if(axis>0)for(const tag of tagLayout()){
   const now=tag.kind==='now',middle=plot+axis/2;
   over.append(svgNode('rect',{class:`holding-tag-box holding-tag-box-${tag.kind}`,x:plot+2.5,y:tag.at-14,width:axis-4,height:28,rx:3,fill:now?tag.colour:'#1b2028',stroke:tag.colour}),
    svgNode('text',{class:`holding-tag holding-tag-${tag.kind}`,x:middle,y:tag.at-2,fill:now?PNL.background:'#f2f4f7','font-size':11,'font-weight':700,'text-anchor':'middle'},tagPrice(tag.value)),
    svgNode('text',{class:`holding-tag-note holding-tag-note-${tag.kind}`,x:middle,y:tag.at+10,fill:now?PNL.background:tag.colour,'font-size':10,'font-weight':600,'text-anchor':'middle'},tag.note));
  }
  say();
 };
 const schedule=()=>{if(pending||disposed)return;pending=true;frame(draw);};
 // A primitive is told about every repaint, including price-scale drags that
 // raise no public event. The range and size events cover builds without it.
 const primitive={updateAllViews:schedule};
 const attached=series.all.filter(item=>typeof item.attachPrimitive==='function');for(const item of attached)item.attachPrimitive(primitive);
 const scale=chart.timeScale();scale.subscribeVisibleLogicalRangeChange?.(schedule);scale.subscribeSizeChange?.(schedule);
 schedule();
 return {schedule,update(next){holding=next;schedule();},setData(next){data=next;schedule();},
  dispose(){disposed=true;scale.unsubscribeVisibleLogicalRangeChange?.(schedule);scale.unsubscribeSizeChange?.(schedule);for(const item of attached)item.detachPrimitive?.(primitive);}};
}
const nextFrame=fn=>globalThis.requestAnimationFrame?globalThis.requestAnimationFrame(fn):fn();
export async function mountExpandedChart(host,{row,range,type='line',benchmarks=[],onTypeChange=()=>{},isCurrent=()=>true,holding=null,selected=null,onSelect=()=>{},showVolume=true,history=null,view=null},{document:doc=globalThis.document,loadLibrary:load=loadLibrary,frame=nextFrame,delay=(fn,ms)=>setTimeout(fn,ms),cancelDelay=id=>clearTimeout(id)}={}){
 const MAX_LOADED=20000;
 let data=chartObservations(history?.points??row?.points,MAX_LOADED);
 if(data.line.length<2)throw new Error('At least two chart observations are required.');
 const overlays=benchmarkLines(benchmarks),comparing=overlays.length>0;
 // A comparison is percent change from the start of the chosen range. The base
 // is fixed, not taken from whatever is on screen, so loading or panning into
 // older bars never shifts the lines.
 const anchor=row.points[0],anchorTime=Date.parse(anchor.timestamp)/1000;
 const toScale=comparing?value=>(value/anchor.price-1)*100:value=>value;
 const bases=new Map(overlays.map(o=>[o.symbol,(o.data.find(p=>p.time>=anchorTime)??o.data.at(-1)).value]));
 const library=await load();
 if(!isCurrent()||!host.isConnected)return null;
 const element=(tag,className,text)=>{const el=doc.createElement(tag);if(className)el.className=className;if(text!==undefined)el.textContent=text;return el;};
 const root=element('div','expanded-stock-chart'),toolbar=element('div','expanded-chart-toolbar');toolbar.setAttribute('aria-label','Expanded stock chart controls');
 const modes=element('div','expanded-chart-modes');modes.setAttribute('role','group');modes.setAttribute('aria-label','Chart style');
 const lineButton=element('button','','Line'),candleButton=element('button','','Candles');lineButton.type=candleButton.type='button';candleButton.disabled=data.candleCount<2;
 if(candleButton.disabled)candleButton.title='At least two verified OHLC bars are needed for candles.';
 modes.append(lineButton,candleButton);toolbar.append(modes);
 const zoomOut=element('button','','−'),zoomIn=element('button','','+'),reset=element('button','','Reset');
 for(const [button,label]of [[zoomOut,'Zoom out'],[zoomIn,'Zoom in'],[reset,'Reset chart view']]){button.type='button';button.setAttribute('aria-label',label);toolbar.append(button);}
 const heading=element('p','expanded-chart-axis-label',comparing?`${row.symbol} vs index proxies · Percent change · Time in New York`:`${row.symbol} · USD · Time in New York`),readout=element('p','expanded-chart-readout'),canvas=element('div','expanded-chart-canvas');
 canvas.setAttribute('role','img');canvas.setAttribute('aria-label',`${row.symbol} interactive price and volume chart. Price in USD on the right axis; New York time on the bottom axis.`);
 const slider=element('input','expanded-chart-slider');slider.type='range';slider.min='0';slider.max=String(data.observations.length-1);slider.step='1';slider.setAttribute('aria-label','Inspect stock chart');
 const help=element('p','tiny-note expanded-chart-help','Drag to pan; scroll or pinch to zoom. Touch and hold to inspect, or use the slider with arrow keys.');
 const coverage=element('p','tiny-note expanded-chart-coverage',`${data.candleCount}/${data.line.length} bars have verified OHLC; ${data.volumeCount}/${data.line.length} have volume. Missing candles and volume stay gaps. IEX covers one exchange.${comparing?` Overlays: ${overlays.map(o=>`${o.label} (${o.symbol})`).join(', ')} — tradeable ETF proxies, not the indexes themselves.`:''}`);
 const credit=element('a','expanded-chart-attribution','TradingView Lightweight Charts™ · © 2025 TradingView, Inc.');credit.href='https://www.tradingview.com/';credit.target='_blank';credit.rel='noopener noreferrer';
 let plotArea=canvas,info=null;
 if(holding){
  plotArea=element('div','holding-overlay-wrap');plotArea.append(canvas);canvas.className+=' has-holding-overlay';
  info=element('p','holding-extreme-info');info.hidden=true;info.setAttribute('role','status');
 }
 root.append(toolbar,heading,readout,plotArea,...(info?[info]:[]),slider,help,coverage,credit);host.replaceChildren(root);
 let chart,overlay=null,blank=()=>false,disposed=false,selectedType=type==='candles'&&data.candleCount>=2?'candles':'line';
 const options=chartOptions(range);
 // The tint and level lines sit beneath the series, so the chart itself is clear.
 if(holding){options.layout.background={type:'solid',color:'transparent'};const widest=Math.max(holding.current??0,...(holding.lots??[]).map(lot=>lot.price));if(widest)options.rightPriceScale.minimumWidth=Math.max(68,tagPrice(widest).length*7+14);}
 try{chart=library.createChart(canvas,options);}catch(error){host.replaceChildren();throw error;}
 const lines=chart.addSeries(library.LineSeries,{color:COLORS.line,lineWidth:2,priceLineVisible:true,visible:selectedType==='line'});
 const candles=chart.addSeries(library.CandlestickSeries,{upColor:COLORS.up,downColor:COLORS.down,borderVisible:false,wickUpColor:COLORS.up,wickDownColor:COLORS.down,visible:selectedType==='candles'});
 // A hidden histogram is not added at all, so its pane leaves no empty space.
 const volume=showVolume&&data.volumeCount>0?chart.addSeries(library.HistogramSeries,{priceFormat:{type:'volume'},priceLineVisible:false,lastValueVisible:true},1):null;
 const overlaySeries=overlays.map(overlay=>({overlay,series:chart.addSeries(library.LineSeries,{color:overlay.color,lineWidth:1,priceLineVisible:false,lastValueVisible:false,crosshairMarkerVisible:false})}));
 const scaledCandle=bar=>bar.open===undefined||!comparing?bar:{time:bar.time,open:toScale(bar.open),high:toScale(bar.high),low:toScale(bar.low),close:toScale(bar.close)};
 let times=[];
 const fill=()=>{
  lines.setData(comparing?data.line.map(p=>({time:p.time,value:toScale(p.value)})):data.line);
  candles.setData(data.candles.map(scaledCandle));volume?.setData(data.volume);
  for(const {overlay:o,series}of overlaySeries){const base=bases.get(o.symbol);series.setData(o.data.map(p=>({time:p.time,value:(p.value/base-1)*100})));}
  times=[...new Set([...data.line,...overlays.flatMap(o=>o.data)].map(p=>p.time))].sort((a,b)=>a-b);
 };
 fill();
 if(comparing||holding){
  const text=value=>comparing?`${value.toFixed(2)}%`:value.toFixed(2);
  for(const series of [lines,candles,...overlaySeries.map(o=>o.series)])series.applyOptions({priceFormat:{type:'custom',minMove:.01,formatter:text,tickmarksFormatter:values=>values.map(value=>blank(value)?'':text(value))}});
 }
 if(volume)chart.panes()[1]?.setHeight(84);
 // The series runs to the price scale: a line ends on the edge itself, and the
 // last candle keeps the half slot its body needs.
 const fitted=()=>selectedType==='candles'?{from:0,to:times.length-1}:{from:.5,to:times.length-1.5};
 let atFit=true;
 const fit=()=>{atFit=true;chart.timeScale().fitContent();if(times.length>2)chart.timeScale().setVisibleLogicalRange(fitted());};
 // Own price labels would duplicate the "now" tag.
 const ownLabels=value=>{const shown=!(value&&price(value.current));for(const series of [lines,candles])series.applyOptions({priceLineVisible:shown,lastValueVisible:shown});};
 fit();
 let byTime=new Map(data.observations.map((point,index)=>[point.time,index]));
 const inspect=(index,moveCrosshair=false)=>{
  if(disposed||!isCurrent())return;
  const i=Math.max(0,Math.min(data.observations.length-1,Number.isInteger(index)?index:data.observations.length-1)),point=data.observations[i],bar=point.ohlc;
  const values=bar?`O ${dollars(bar.open)}  H ${dollars(bar.high)}  L ${dollars(bar.low)}  C ${dollars(bar.close)}`:`Close ${dollars(point.price)} · OHLC unavailable`;
  readout.textContent=`${formatChartTime(point.time)} · ${values} · V ${bar?.volume==null?'unavailable':bar.volume.toLocaleString('en-US')}`;
  slider.value=String(i);slider.setAttribute('aria-valuetext',readout.textContent);
  if(moveCrosshair&&(selectedType==='line'||bar))chart.setCrosshairPosition(toScale(point.price),point.time,selectedType==='line'?lines:candles);
 };
 const selectMode=(next,notify=true)=>{
  if(disposed||!isCurrent()||next==='candles'&&data.candleCount<2)return;
  selectedType=next;lines.applyOptions({visible:next==='line'});candles.applyOptions({visible:next==='candles'});
  if(notify){if(atFit)fit();overlay?.schedule();}
  lineButton.setAttribute('aria-pressed',String(next==='line'));candleButton.setAttribute('aria-pressed',String(next==='candles'));if(notify)onTypeChange(next);
 };
 const events=[];const on=(el,event,fn)=>{el.addEventListener(event,fn);events.push([el,event,fn]);};
 on(lineButton,'click',()=>selectMode('line'));on(candleButton,'click',()=>selectMode('candles'));
 for(const event of ['pointerdown','wheel'])on(canvas,event,()=>{atFit=false;});
 const zoom=factor=>{if(disposed||!isCurrent())return;const scale=chart.timeScale(),visible=scale.getVisibleLogicalRange();if(!visible)return;const middle=(visible.from+visible.to)/2,span=Math.max(3,Math.min(data.line.length*3,(visible.to-visible.from)*factor));atFit=false;scale.setVisibleLogicalRange({from:middle-span/2,to:middle+span/2});};
 on(zoomIn,'click',()=>zoom(.7));on(zoomOut,'click',()=>zoom(1.4));on(reset,'click',()=>{if(!disposed&&isCurrent())fit();});
 on(slider,'input',()=>inspect(Number(slider.value),true));
 const crosshair=event=>inspect(byTime.get(event.time)??data.observations.length-1);chart.subscribeCrosshairMove(crosshair);
 selectMode(selectedType,false);inspect(data.observations.length-1);
 if(holding){
  ownLabels(holding);
  const active=()=>selectedType==='candles'?candles:lines;active.all=[lines,candles];
  overlay=holdingOverlay({doc,chart,library,wrap:plotArea,info,data,range,symbol:row.symbol,series:active,mode:()=>selectedType,holding,selected,onSelect,frame,toScale,blankLabels:fn=>{blank=fn;}});
 }
 // Older bars are asked for as the reader nears the left edge: one request at a
 // time, after the gesture pauses, until the symbol's history runs out.
 let loading=false,timer=null,exhausted=!history||history.done===true,retryAt=0;
 const atStart=()=>chart.timeScale().applyOptions?.({fixLeftEdge:true});
 const wanted=visible=>!disposed&&!exhausted&&!loading&&!atFit&&Boolean(visible)&&visible.from<10&&Date.now()>=retryAt&&isCurrent();
 const prepend=next=>{
  const visible=chart.timeScale().getVisibleLogicalRange(),first=times[0];
  data=chartObservations(next.points,MAX_LOADED);
  for(const {overlay:o}of overlaySeries){const found=benchmarkLines([{symbol:o.symbol,color:o.color,points:next.spy}])[0];if(found)o.data=found.data;}
  fill();byTime=new Map(data.observations.map((point,index)=>[point.time,index]));
  slider.max=String(data.observations.length-1);candleButton.disabled=data.candleCount<2;
  // The same bars stay on screen: shift the view by the slots added before it.
  const added=times.indexOf(first);
  if(visible&&added>=0)chart.timeScale().setVisibleLogicalRange({from:visible.from+added,to:visible.to+added});
  overlay?.setData(data);
 };
 const loadOlder=async()=>{
  timer=null;if(!wanted(chart.timeScale().getVisibleLogicalRange()))return;
  loading=true;let next=null;
  try{next=await history.load();if(next&&!disposed&&isCurrent())prepend(next);}catch{next=null;}
  loading=false;if(disposed)return;
  if(!next){retryAt=Date.now()+10000;return;}
  if(next.done){exhausted=true;atStart();}else nearEdge(chart.timeScale().getVisibleLogicalRange());
 };
 const nearEdge=visible=>{if(!wanted(visible))return;if(timer!==null)cancelDelay(timer);timer=delay(loadOlder,250);};
 chart.timeScale().subscribeVisibleLogicalRangeChange?.(nearEdge);
 if(history?.done)atStart();
 // A rebuild on fresh data puts the reader back where they had panned to.
 if(view){
  const index=times.findIndex(t=>t>=view.time);
  if(index>=0){atFit=false;chart.timeScale().setVisibleLogicalRange({from:index+view.offset,to:index+view.offset+view.span});}
 }
 const currentView=()=>{
  const visible=atFit?null:chart.timeScale().getVisibleLogicalRange();if(!visible)return null;
  const index=Math.max(0,Math.min(times.length-1,Math.floor(visible.from)));
  return {time:times[index],offset:visible.from-index,span:visible.to-visible.from};
 };
 return{view:currentView,update(next){if(disposed||!overlay||!next)return;ownLabels(next);overlay.update(next);},dispose(){if(disposed)return;disposed=true;if(timer!==null)cancelDelay(timer);chart.timeScale().unsubscribeVisibleLogicalRangeChange?.(nearEdge);overlay?.dispose();for(const[el,event,fn]of events)el.removeEventListener(event,fn);chart.unsubscribeCrosshairMove(crosshair);chart.remove();host.replaceChildren();}};
}
