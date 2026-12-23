'use strict';
// Разные источники не объединяются в «полный рынок»: история и живые события помечены отдельно.
let liquidationRun=0, liquidationTimer=null, liquidationObserved=null, liquidationSockets=[], liquidationIntervals=[], liquidationReconnect=[];
function closeLiquidationFeeds(){
 clearTimeout(liquidationTimer);liquidationIntervals.forEach(clearInterval);liquidationReconnect.forEach(clearTimeout);
 liquidationIntervals=[];liquidationReconnect=[];for(const s of liquidationSockets){s.onclose=null;s.close()}liquidationSockets=[];
}
function reloadLiquidations(){
 const run=++liquidationRun,symbol=settings.symbol,panel=document.querySelector('#liquidationPanel');
 closeLiquidationFeeds();liquidationObserved=null;redraw();if(!panel.open)return;
 const status=document.querySelector('#liquidationStatus'),table=document.querySelector('#liquidationTable');
 const histories={bitget:[],htx:[],gate:[]}, live={binance:[],bybit:[],okx:[]};
 const states={bitget:'загрузка',htx:'загрузка',gate:'загрузка',binance:'подключение',bybit:'подключение',okx:'подключение'};
 const names={bitget:'Bitget',htx:'HTX',gate:'Gate',binance:'Binance WS',bybit:'Bybit WS',okx:'OKX WS'};
 const priceKinds={bitget:'цена биржи',htx:'цена банкротства',gate:'средняя цена',binance:'средняя цена',bybit:'цена банкротства',okx:'цена банкротства'};
 let okxMultiplier=null;
 function render(){
  if(run!==liquidationRun)return;
  status.textContent=Object.keys(states).map(k=>`${names[k]}: ${states[k]}`).join(' · ');
  const events=[...Object.values(histories).flat(),...Object.values(live).flat()].sort((a,b)=>b.t-a.t).slice(0,100);
  liquidationObserved={symbol,events};
  table.innerHTML=events.length?'<table><tr><th>Время</th><th>Биржа / цена</th><th>Позиция</th><th>≈ USDT</th></tr>'+events.map(e=>`<tr><td>${when(e.t)}</td><td>${e.venue}<br>${price(e.price)} <small>${e.priceKind}</small></td><td class="${e.side==='long'?'sell':'buy'}">${e.side==='long'?'лонг':'шорт'}</td><td>${Number.isFinite(e.notional)?num(e.notional,0):'—'}</td></tr>`).join('')+'</table>':'Пока нет полученных событий. Это не означает, что ликвидаций не было.';
  redraw();
 }
 async function historiesPoll(){
  await Promise.all(['bitget','htx','gate'].map(async src=>{
   try{
    const res=await fetch(`api/liquidations?symbol=${encodeURIComponent(symbol)}&source=${src}`),d=await res.json();
    if(!res.ok)throw Error(d.error||'нет ответа');if(run!==liquidationRun)return;
    histories[src]=d.events.map(x=>({...x,venue:names[src],priceKind:priceKinds[src],kind:'history'}));
    states[src]=`${d.events.length} записей${d.truncated?' · частично':''}${d.hasMore?' · не все страницы':''}`;
   }catch(e){if(run===liquidationRun){histories[src]=[];states[src]='ошибка: '+e.message}}
   render();
  }));
  if(run===liquidationRun&&panel.open)liquidationTimer=setTimeout(historiesPoll,30000);
 }
 // OKX публикует размер в контрактах; без проверенного множителя номинал неизвестен.
 fetch(`api/orderbook?symbol=${encodeURIComponent(symbol)}&source=okx_fut`).then(r=>r.ok?r.json():null).then(d=>{if(run===liquidationRun&&d)okxMultiplier=d.contractMultiplier}).catch(()=>{});
 function add(src, rows){
  if(!rows.length)return;
  for(const e of rows){
   if(!Number.isFinite(e.t)||e.t<=0||!Number.isFinite(e.price)||e.price<=0||!['long','short'].includes(e.side))continue;
   live[src].push({...e,venue:names[src],priceKind:priceKinds[src],kind:'live'});
  }
  if(live[src].length>200)live[src].splice(0,live[src].length-200);
  states[src]=`получено ${live[src].length} · поток с момента подключения`;
  render();
 }
 function connect(src){
  if(run!==liquidationRun||!panel.open)return;
  const url=src==='binance'?`wss://fstream.binance.com/market/ws/${symbol.toLowerCase()}@forceOrder`:src==='bybit'?'wss://stream.bybit.com/v5/public/linear':'wss://ws.okx.com:8443/ws/v5/public';
  let ws;try{ws=new WebSocket(url)}catch(_){states[src]='ошибка подключения';render();return}
  liquidationSockets.push(ws);let ping=null;
  ws.onopen=()=>{
   if(run!==liquidationRun){ws.close();return}
   states[src]='соединение открыто; поток с текущего момента';
   if(src==='bybit')ws.send(JSON.stringify({op:'subscribe',args:[`allLiquidation.${symbol}`]}));
   if(src==='okx')ws.send(JSON.stringify({op:'subscribe',args:[{channel:'liquidation-orders',instType:'SWAP'}]}));
   if(src!=='binance'){ping=setInterval(()=>{if(ws.readyState===WebSocket.OPEN)ws.send(src==='bybit'?JSON.stringify({op:'ping'}):'ping')},20000);liquidationIntervals.push(ping)}
   render();
  };
  ws.onmessage=ev=>{
   if(run!==liquidationRun||ev.data==='pong')return;
   let d;try{d=JSON.parse(ev.data)}catch(_){return}
   if(d.event==='error'||d.success===false){states[src]='подписка отклонена';render();return}
   if(src==='binance'&&d.e==='forceOrder'&&d.o?.s===symbol){const o=d.o,p=Number(o.ap)||Number(o.p),q=Number(o.z);add(src,[{t:Number(o.T),side:o.S==='SELL'?'long':o.S==='BUY'?'short':'?',price:p,notional:q>0?p*q:null}])}
   if(src==='bybit'&&d.topic===`allLiquidation.${symbol}`&&Array.isArray(d.data))add(src,d.data.filter(x=>x.s===symbol).map(x=>({t:Number(x.T),side:x.S==='Buy'?'long':x.S==='Sell'?'short':'?',price:Number(x.p),notional:Number(x.p)*Number(x.v)})));
   if(src==='okx'&&d.arg?.channel==='liquidation-orders'&&Array.isArray(d.data)){
    const inst=symbol.slice(0,-4)+'-USDT-SWAP';
    add(src,d.data.filter(x=>x.instId===inst).flatMap(x=>(x.details||[]).map(z=>({t:Number(z.ts),side:z.side==='sell'?'long':z.side==='buy'?'short':'?',price:Number(z.bkPx),notional:okxMultiplier?Number(z.sz)*okxMultiplier*Number(z.bkPx):null}))));
   }
  };
  ws.onerror=()=>{};
  ws.onclose=()=>{clearInterval(ping);if(run===liquidationRun){states[src]='обрыв, переподключение; возможен пропуск';render();liquidationReconnect.push(setTimeout(()=>connect(src),5000))}};
 }
 render();historiesPoll();['binance','bybit','okx'].forEach(connect);
}
document.querySelector('#liquidationPanel').addEventListener('toggle',reloadLiquidations);
// Опубликованные события — отдельная цветовая составляющая карты, не заявки стакана и не прогноз.
function drawLiquidationHeat(){
 if(!settings.bookHeat || !liquidationObserved || liquidationObserved.symbol!==settings.symbol || !candles?.t?.length)return;
 const {plotW,priceH}=box(), bins=new Map();
 for(const e of liquidationObserved.events){
  if(!Number.isFinite(e.t)||!Number.isFinite(e.price)||e.price<=0||!Number.isFinite(e.notional)||e.notional<=0)continue;
  if(e.t<candles.t[0]||e.t>Date.now())continue;
  const i=Math.floor(indexOfTime(e.t));
  if(i<0||i>=candles.t.length||e.t<candles.t[i]||e.t>=candles.t[i]+tfMs())continue;
  const y=Math.round(yOf(e.price)/3)*3;if(y<0||y>=priceH)continue;
  const kind=e.priceKind==='цена банкротства'?'bankrupt':e.priceKind==='средняя цена'?'executed':'other';
  const key=i+':'+y+':'+kind;bins.set(key,(bins.get(key)||0)+e.notional);
 }
 const max=Math.max(1,...bins.values());g.save();
 for(const [key,value] of bins){const [i,y,kind]=key.split(':'),x=xOfIndex(Number(i));if(x+barW()<0||x>plotW)continue;
  const alpha=Math.min(.9,.2+.7*Math.sqrt(value/max));
  g.fillStyle=kind==='bankrupt'?`rgba(163,118,255,${alpha})`:kind==='executed'?`rgba(255,188,66,${alpha})`:`rgba(164,187,211,${alpha})`;
  g.fillRect(x,Number(y)-1,Math.max(2,barW()),3);
 }
 g.restore();
}

function drawPublishedLiquidations(){
 const panel=document.querySelector('#liquidationPanel');
 if(!panel.open||!document.querySelector('#liquidationMarks').checked||!liquidationObserved||liquidationObserved.symbol!==settings.symbol||!candles?.t?.length)return;
 const {plotW,priceH}=box();for(const e of liquidationObserved.events){
  if(!Number.isFinite(e.t)||!Number.isFinite(e.price)||e.price<=0)continue;
  const x=xOfTime(e.t),y=yOf(e.price);if(x<0||x>plotW||y<0||y>priceH)continue;
  g.fillStyle=e.side==='long'?'#f2667a':'#27c2a0';g.beginPath();g.arc(x,y,3.5,0,Math.PI*2);g.fill();g.strokeStyle='#fff';g.lineWidth=1;g.stroke();
 }
}
document.querySelector('#liquidationMarks').addEventListener('change',redraw);
