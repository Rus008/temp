'use strict';
/* REST остаётся источником заполнения разрывов; WS только обновляет текущую свечу. */
let liveTimer = null, liveSocket = null, liveReconnect = null, livePing = null, liveDrawTimer = null, liveStopsTimer = null, lastOtherStopsRefresh = 0;
const liveIntervals = {1:'1m',5:'5m',15:'15m',60:'1h',240:'4h',1440:'1d'};
const bybitIntervals = {1:'1',5:'5',15:'15',60:'60',240:'240',1440:'D'};

function stopLiveCandles() {
  clearTimeout(liveTimer); clearTimeout(liveReconnect); clearInterval(livePing); clearTimeout(liveDrawTimer); clearTimeout(liveStopsTimer);
  liveDrawTimer=liveStopsTimer=null;
  liveTimer = liveReconnect = livePing = null;
  if (liveSocket) { const old=liveSocket; liveSocket=null; old.onclose=null; old.onerror=null; old.close(); }
}
function liveCurrent(ctx) {
  return ctx.run === chartRun && ctx.symbol === settings.symbol && ctx.tf === settings.tf && ctx.src === settings.chartSrc && candles && candles.t.length;
}
function liveRender(appended) {
  if (appended && view.end >= candles.t.length-appended-2) view.end += appended;
  redraw();
  if ((settings.liqTf === 0 || settings.liqTf === settings.tf) && !liveStopsTimer) {
    liveStopsTimer=setTimeout(()=>{liveStopsTimer=null;refreshStops();},2000);
  } else if (settings.liqTf && settings.liqTf !== settings.tf && Date.now()-lastOtherStopsRefresh > 30000) {
    lastOtherStopsRefresh=Date.now(); refreshStops();
  }
}
function parseWsCandle(msg, ctx) {
  let row, eventTime;
  if (ctx.src.startsWith('binance_')) {
    const k=msg.k;
    if (msg.e!=='kline' || !k || msg.s!==ctx.symbol || k.s!==ctx.symbol || k.i!==liveIntervals[ctx.tf]) return null;
    row={t:Number(k.t),o:Number(k.o),h:Number(k.h),l:Number(k.l),c:Number(k.c),v:Number(k.q),b:Number(k.Q),oi:null};
    eventTime=Number(msg.E);
  } else {
    const topic=`kline.${bybitIntervals[ctx.tf]}.${ctx.symbol}`;
    if (msg.topic!==topic || !Array.isArray(msg.data) || msg.data.length!==1) return null;
    const k=msg.data[0];
    if (String(k.interval)!==bybitIntervals[ctx.tf]) return null;
    row={t:Number(k.start),o:Number(k.open),h:Number(k.high),l:Number(k.low),c:Number(k.close),v:Number(k.turnover),b:null,oi:null};
    eventTime=Number(msg.ts);
  }
  if (!Number.isSafeInteger(row.t) || row.t%(ctx.tf*60000)!==0 || !Number.isFinite(eventTime) || eventTime<=0 ||
      !['o','h','l','c','v'].every(k=>Number.isFinite(row[k]) && row[k]>=0) ||
      (row.b!==null && (!Number.isFinite(row.b) || row.b<0))) return null;
  return {row,eventTime};
}
async function startLiveCandles(run) {
  stopLiveCandles();
  const ctx={run,symbol:settings.symbol,tf:settings.tf,src:settings.chartSrc,busy:false,lastWsAt:0,wsSeq:0};
  const status=document.querySelector('#liveStatus');
  let lastEvent=0, wsHealthy=false, restError=null;
  const rest = async () => {
    if (!liveCurrent(ctx) || ctx.busy) return;
    ctx.busy=true; const startedSeq=ctx.wsSeq;
    try {
      const from=Math.max(config.completeTo,candles.t[candles.t.length-1]+(candles.t[candles.t.length-1]<config.completeTo?tfMs():0));
      const res=await fetch(`api/live-candles?symbol=${encodeURIComponent(ctx.symbol)}&tf=${ctx.tf}&from=${from}&src=${encodeURIComponent(ctx.src)}`);
      const d=await res.json(); if(!res.ok) throw Error(d.error || 'данные недоступны');
      if(!liveCurrent(ctx)) return;
      const keys=['t','o','h','l','c','v','b','oi']; let appended=0,last=candles.t.length-1;
      for(let i=0;i<d.t.length;i++) {
        if(d.t[i]<candles.t[last]) continue;
        if(d.t[i]===candles.t[last]) {
          // REST-запрос мог начаться до более свежего сообщения WS.
          if(ctx.wsSeq>startedSeq) continue;
          for(const k of keys) if(k!=='oi' || d[k][i]!=null) candles[k][last]=d[k][i];
        } else {
          if(d.t[i]!==candles.t[last]+ctx.tf*60000) {
            if(appended) liveRender(appended);
            throw Error('REST вернул разрыв свечей; последующие свечи не добавлены');
          }
          for(const k of keys) candles[k].push(d[k][i]); last++; appended++;
        }
      }
      liveRender(appended); restError=null;
      status.textContent=`${sourceName(ctx.src)}: ${wsHealthy?'WebSocket + сверка REST':'REST'} · ${new Date(d.updated).toLocaleTimeString('ru-RU')} · покрытие сделок отдельно`;
    } catch(e) {
      restError=e.message;
      if(liveCurrent(ctx)) status.textContent=`${wsHealthy?'WebSocket работает; REST-догрузка недоступна':'Обновление свечей недоступно'}: ${e.message} · возможен разрыв`;
    } finally {
      ctx.busy=false;
      if(liveCurrent(ctx)) { clearTimeout(liveTimer); liveTimer=setTimeout(rest,15000); }
    }
  };
  const connect = () => {
    if(!liveCurrent(ctx) || !liveIntervals[ctx.tf]) return;
    const stream=`${ctx.symbol.toLowerCase()}@kline_${liveIntervals[ctx.tf]}`;
    const url=ctx.src==='binance_spot' ? `wss://data-stream.binance.vision/ws/${stream}` :
      ctx.src==='binance_fut' ? `wss://fstream.binance.com/market/ws/${stream}` :
      ctx.src==='bybit_spot' ? 'wss://stream.bybit.com/v5/public/spot' : 'wss://stream.bybit.com/v5/public/linear';
    let ws;
    try { ws=new WebSocket(url); } catch(e) {liveReconnect=setTimeout(connect,10000);return;}
    liveSocket=ws;
    ws.onopen=()=>{
      if(!liveCurrent(ctx)||ws!==liveSocket){ws.close();return;}
      lastEvent=0; wsHealthy=false;
      if(ctx.src.startsWith('bybit_')) {
        ws.send(JSON.stringify({op:'subscribe',args:[`kline.${bybitIntervals[ctx.tf]}.${ctx.symbol}`]}));
        clearInterval(livePing);livePing=setInterval(()=>{if(ws.readyState===WebSocket.OPEN)ws.send(JSON.stringify({op:'ping'}));},20000);
      }
      // После переподключения запрашиваем REST: WS сам по себе не восстанавливает пропущенные свечи.
      rest();
    };
    ws.onmessage=e=>{
      if(!liveCurrent(ctx)||ws!==liveSocket)return;
      let parsed;try{parsed=parseWsCandle(JSON.parse(e.data),ctx);}catch(_){return;}
      if(!parsed || parsed.eventTime<lastEvent)return;
      const row=parsed.row, last=candles.t.length-1, width=ctx.tf*60000;
      if(row.t<candles.t[last])return;
      // Нельзя перескочить через пропущенные бары: сначала REST-догрузка.
      if(row.t>candles.t[last]+width) { wsHealthy=false;status.textContent='WebSocket: обнаружен разрыв свечей, запрашиваю REST';rest();return; }
      if(row.t>Date.now()+width)return;
      lastEvent=parsed.eventTime; ctx.lastWsAt=Date.now(); ctx.wsSeq++; wsHealthy=true;
      const keys=['t','o','h','l','c','v','b','oi'];let appended=0;
      if(row.t===candles.t[last]) { for(const k of keys) if(k!=='oi')candles[k][last]=row[k]; }
      else { for(const k of keys)candles[k].push(row[k]);appended=1; }
      if(appended) liveRender(appended);
      else if(!liveDrawTimer) liveDrawTimer=setTimeout(()=>{liveDrawTimer=null;if(liveCurrent(ctx))liveRender(0);},1000);
      status.textContent=`${sourceName(ctx.src)}: WebSocket · ${new Date(ctx.lastWsAt).toLocaleTimeString('ru-RU')}${restError?' · REST-догрузка недоступна: '+restError:''} · покрытие сделок отдельно`;
    };
    ws.onerror=()=>{};
    ws.onclose=()=>{
      if(ws!==liveSocket)return;
      liveSocket=null;clearInterval(livePing);wsHealthy=false;
      if(liveCurrent(ctx)){status.textContent='WebSocket отключён; продолжаю REST и переподключение';rest();liveReconnect=setTimeout(connect,5000);}
    };
  };
  rest();connect();
}
