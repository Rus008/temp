'use strict';
(() => {
  const el=s=>document.querySelector(s),box=el('#watchlist'),status=el('#watchStatus');
  let rows=[],bySymbol=new Map(),sort='volume',direction=-1,generation=0,updated=0,wsUpdated=0;
  let socket=null,reconnect=null,heartbeat=null,subscriptionTimer=null,pollTimer=null,drawTimer=null,connection='REST',lastError='';
  let favorites=new Set(load('watchFavorites')||[]);
  const favKey=s=>`${el('#watchExchange').value}|${el('#watchMarket').value}|${s}`;
  const bound=id=>el(id).value===''?null:Number(el(id).value);
  const within=(n,lo,hi)=>lo===null&&hi===null||n!=null&&(lo===null||n>=lo)&&(hi===null||n<=hi);
  const num=x=>x===null||x===undefined||x===''||!Number.isFinite(Number(x))?null:Number(x);
  function render(){
    const q=el('#watchSearch').value.trim().toUpperCase(),min=Number(el('#watchMin').value)||0,dir=el('#watchDirection').value;
    const lo=bound('#watchPriceMin'),hi=bound('#watchPriceMax'),cl=bound('#watchChangeMin'),ch=bound('#watchChangeMax'),tl=bound('#watchTradesMin');
    const filtered=rows.filter(r=>r.symbol.includes(q)&&(r.volume??0)>=min&&(dir==='all'||r.change!==null&&(dir==='up'?r.change>0:r.change<0))&&within(r.price,lo,hi)&&within(r.change,cl,ch)&&within(r.trades,tl,null)&&(!el('#watchFavOnly').checked||favorites.has(favKey(r.symbol))));
    filtered.sort((a,b)=>{const x=a[sort],y=b[sort];if(x==null)return y==null?0:1;if(y==null)return -1;return direction*(typeof x==='string'?x.localeCompare(y):x-y)});
    const value=(n,max=2)=>n==null?'—':n.toLocaleString('ru-RU',{maximumFractionDigits:max});
    el('#watchRows').innerHTML=filtered.map(r=>`<tr data-symbol="${r.symbol}"><td><button data-favorite="${r.symbol}" title="В избранное">${favorites.has(favKey(r.symbol))?'★':'☆'}</button></td><td>${r.symbol}</td><td>${value(r.price,8)}</td><td class="${r.change>=0?'buy':'sell'}">${r.change==null?'—':value(r.change)+'%'}</td><td>${value(r.volume,0)}</td><td>${value(r.trades,0)}</td></tr>`).join('');
    const ws=wsUpdated?` · WS ${new Date(wsUpdated).toLocaleTimeString('ru-RU')}`:'';
    status.textContent=`Показано ${filtered.length} из ${rows.length} · REST ${new Date(updated).toLocaleTimeString('ru-RU')} · ${connection}${ws}${lastError?' · '+lastError:''}`;
  }
  function scheduleRender(){if(!drawTimer)drawTimer=setTimeout(()=>{drawTimer=null;if(updated&&!box.hidden)render()},1000)}
  function stopSocket(){
    clearTimeout(reconnect);clearTimeout(subscriptionTimer);clearInterval(heartbeat);clearTimeout(drawTimer);
    reconnect=subscriptionTimer=heartbeat=drawTimer=null;
    if(socket){const s=socket;socket=null;s.onclose=null;s.onerror=null;s.close()}
  }
  function stop(){++generation;clearTimeout(pollTimer);pollTimer=null;stopSocket()}
  function startSocket(n,exchange,market){
    if(n!==generation||box.hidden||!rows.length)return;
    let url=exchange==='binance'?(market==='spot'?'wss://data-stream.binance.vision/ws/!miniTicker@arr':'wss://fstream.binance.com/market/ws/!ticker@arr'):`wss://stream.bybit.com/v5/public/${market==='spot'?'spot':'linear'}`;
    let ws;try{ws=new WebSocket(url)}catch(e){connection='REST · WS недоступен';scheduleRender();reconnect=setTimeout(()=>startSocket(n,exchange,market),10000);return}
    socket=ws;connection='REST · WS подключается';scheduleRender();
    ws.onopen=()=>{
      if(n!==generation||socket!==ws||box.hidden){ws.close();return}
      connection='REST + WebSocket';scheduleRender();
      if(exchange==='bybit'){
        // Spot: не больше 10 подписок в запросе. Используем те же пачки и для linear.
        const topics=rows.map(r=>'tickers.'+r.symbol);let i=0;
        const sendBatch=()=>{if(n!==generation||socket!==ws||ws.readyState!==WebSocket.OPEN)return;
          if(i<topics.length){ws.send(JSON.stringify({op:'subscribe',args:topics.slice(i,i+10)}));i+=10;subscriptionTimer=setTimeout(sendBatch,120)} };
        sendBatch();heartbeat=setInterval(()=>{if(socket===ws&&ws.readyState===WebSocket.OPEN)ws.send(JSON.stringify({op:'ping'}))},20000);
      }
    };
    ws.onmessage=e=>{
      if(n!==generation||socket!==ws||box.hidden)return;
      let data;try{data=JSON.parse(e.data)}catch(_){return}
      if(exchange==='bybit'&&data.op==='subscribe'&&data.success===false){connection='REST · часть подписок WS отклонена';scheduleRender();return}
      let batch;
      if(exchange==='binance')batch=Array.isArray(data)?data:[];
      else batch=data.topic?.startsWith('tickers.')&&data.data?[data.data]:[];
      let changed=false;
      for(const x of batch){
        const symbol=exchange==='binance'?x.s:x.symbol,row=bySymbol.get(symbol);
        if(!row||!symbol.endsWith('USDT'))continue;
        const eventTime=num(exchange==='binance'?x.E:data.ts);
        if(eventTime===null||eventTime<(row._event||0))continue;
        let price,volume,change,trades;
        if(exchange==='binance'){
          price=num(x.c);volume=num(x.q);trades=num(x.n);
          const prev=num(x.o);change=market==='fut'?num(x.P):(price!==null&&prev>0?(price/prev-1)*100:null);
        }else{price=num(x.lastPrice);volume=num(x.turnover24h);const pct=num(x.price24hPcnt);change=pct===null?null:pct*100;trades=null}
        if(price!==null&&price>0)row.price=price;
        if(volume!==null&&volume>=0)row.volume=volume;
        if(change!==null)row.change=change;
        if(trades!==null&&trades>=0)row.trades=trades;
        row._event=eventTime;row._wsAt=Date.now();changed=true;
      }
      if(changed){wsUpdated=Date.now();scheduleRender()}
    };
    ws.onerror=()=>{};
    ws.onclose=()=>{if(socket!==ws)return;socket=null;clearInterval(heartbeat);clearTimeout(subscriptionTimer);connection='REST · WS переподключается';scheduleRender();
      if(n===generation&&!box.hidden)reconnect=setTimeout(()=>startSocket(n,exchange,market),5000)};
  }
  async function loadSnapshot(n,exchange,market,initial){
    const started=Date.now();
    try{
      const response=await fetch(`/api/markets?exchange=${exchange}&market=${market}`),data=await response.json();
      if(n!==generation||box.hidden)return;
      if(!response.ok)throw Error(data.error||'Ошибка биржи');
      if(!Array.isArray(data.rows)||data.exchange!==exchange||data.market!==market)throw Error('Неверный ответ списка рынков');
      const before=bySymbol;rows=data.rows.filter(r=>typeof r.symbol==='string'&&/^[A-Z0-9]+USDT$/.test(r.symbol));
      for(const r of rows){const old=before.get(r.symbol);if(old?._wsAt>started)Object.assign(r,{price:old.price,volume:old.volume,change:old.change,_wsAt:old._wsAt,_event:old._event})}
      bySymbol=new Map(rows.map(r=>[r.symbol,r]));updated=data.updated;lastError='';render();
      const changed=before.size!==bySymbol.size||[...before.keys()].some(s=>!bySymbol.has(s));
      if(initial||!socket||exchange==='bybit'&&changed){stopSocket();startSocket(n,exchange,market)}
    }catch(e){if(n===generation&&!box.hidden){lastError=e.message;if(updated)render();else status.textContent=e.message}}
    finally{if(n===generation&&!box.hidden){clearTimeout(pollTimer);pollTimer=setTimeout(()=>loadSnapshot(n,exchange,market,false),60000)}}
  }
  function refresh(){
    stop();const n=generation,exchange=el('#watchExchange').value,market=el('#watchMarket').value;
    status.textContent='Загружаю рынки…';updated=0;wsUpdated=0;rows=[];bySymbol=new Map();connection='REST';lastError='';el('#watchRows').textContent='';
    loadSnapshot(n,exchange,market,true);
  }
  function close(){box.hidden=true;stop()}
  el('#watchButton').addEventListener('click',()=>{if(box.hidden){box.hidden=false;refresh()}else close()});
  el('#watchClose').addEventListener('click',close);
  for(const id of ['#watchExchange','#watchMarket'])el(id).addEventListener('change',refresh);
  for(const id of ['#watchSearch','#watchMin','#watchDirection','#watchPriceMin','#watchPriceMax','#watchChangeMin','#watchChangeMax','#watchTradesMin','#watchFavOnly'])el(id).addEventListener('input',()=>{if(updated)render()});
  el('#watchRefresh').addEventListener('click',refresh);
  box.querySelectorAll('[data-sort]').forEach(h=>h.addEventListener('click',()=>{const key=h.dataset.sort;direction=sort===key?-direction:(key==='symbol'?1:-1);sort=key;if(updated)render()}));
  el('#watchRows').addEventListener('click',e=>{const fav=e.target.closest('[data-favorite]');if(fav){const key=favKey(fav.dataset.favorite);if(favorites.has(key))favorites.delete(key);else favorites.add(key);save('watchFavorites',[...favorites]);render();return}const row=e.target.closest('[data-symbol]');if(!row)return;settings.symbol=row.dataset.symbol;settings.chartSrc=el('#watchExchange').value+(el('#watchMarket').value==='spot'?'_spot':'_fut');el('#chartSrc').value=settings.chartSrc;save('settings',settings);el('#symbol').value=settings.symbol;close();openSymbol()});
})();
