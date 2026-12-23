'use strict';
/* Публичные снимки разных рынков. Это лимитные заявки, не скрытые стоп-ордера. */
(() => {
 const VENUES=[['binance_spot','Binance Spot'],['binance_fut','Binance Futures'],['bybit_spot','Bybit Spot'],['bybit_fut','Bybit Futures'],['okx_spot','OKX Spot'],['okx_fut','OKX Swap'],['gate_spot','Gate Spot'],['gate_fut','Gate Futures'],['bitget_spot','Bitget Spot'],['bitget_fut','Bitget Futures'],['mexc_spot','MEXC Spot'],['mexc_fut','MEXC Futures'],['htx_spot','HTX Spot'],['htx_fut','HTX Futures'],['kraken_spot','Kraken Spot'],['coinbase_spot','Coinbase Spot']];
 const MAX_AGE=90000,INTERVAL=30000, el=id=>document.querySelector(id);
 const safe=x=>String(x).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
 let run=0,timer=null,ctx='',books=new Map(),states=new Map(),samples=[],controllers=[],bookHits=[];
 const valid=()=>[...books.values()].filter(b=>b.symbol===settings.symbol && Date.now()-b.received<MAX_AGE);
 const active=()=>!!el('#bookOn').checked;
 function cancel(){++run;clearTimeout(timer);controllers.forEach(c=>c.abort());controllers=[];}
 function reset(){cancel();ctx=settings.symbol;books.clear();states=new Map(VENUES.map(([id])=>[id,'ожидание']));samples=[];redraw();if(active())poll();else {el('#bookStatus').textContent='Выключено';el('#bookLevels').textContent='';}}
 function info(level){
  const booksNow=valid(),band=Number(el('#bookBand').value)/100,z=aggregateBookBehind(booksNow,level,band),mid=candles?.c?.at(-1);
  const eligible=booksNow.filter(b=>{const q=bookBehind(b,level,band);return q&&q.visible&&!q.crossed});
  const clusters=largeBookClusters(eligible,[level],band,Number(el('#bookMin').value),mid*.0005);
  return {...z,total:clusters.reduce((sum,c)=>sum+c.usd,0),clusters:clusters.length};
 }

 function status(){
  const v=valid(),pending=[...states.values()].filter(x=>x==='загрузка'||x==='ожидание').length;
  el('#bookStatus').textContent=`${settings.symbol}: снимки за последние 90 с: ${v.length}/${VENUES.length} рынков${pending?' · загрузка '+pending:''} · обновление после цикла + 30 с`;
  const lines=VENUES.map(([id,name])=>{const b=books.get(id),fresh=b&&Date.now()-b.received<MAX_AGE;
   return `<tr><td>${name}</td><td>${fresh?`${b.bids.length}/${b.asks.length}`:safe(states.get(id)||'ожидание')}</td><td>${fresh?`${price(b.bids.at(-1)[0])} – ${price(b.asks.at(-1)[0])}`:'—'}</td></tr>`}).join('');
  el('#bookVenues').innerHTML='<table><tr><th>Биржа / рынок</th><th>Bid / ask</th><th>Границы цены</th></tr>'+lines+'</table>';
  const levels=(!candles?.c?.length?[]:stops?.levels||[]).filter(x=>Number.isFinite(x.price)).sort((a,b)=>Math.abs(a.price-candles.c.at(-1))-Math.abs(b.price-candles.c.at(-1))).slice(0,10);
  el('#bookLevels').innerHTML=levels.length?'<table><tr><th>Уровень</th><th>Крупные скопления в зоне</th><th>Покрыто рынков</th></tr>'+levels.map(l=>{const z=info(l);return `<tr><td>${price(l.price)}</td><td>${z.seen?(z.clusters?money(z.total):'не видно выше порога'):'неизвестно'}</td><td>${z.seen}/${VENUES.length} (${z.complete} полностью)</td></tr>`}).join('')+'</table>':'Уровни ещё не рассчитаны.';
 }
 async function poll(){
  if(!active()||!settings.symbol)return;
  const my=++run,symbol=settings.symbol,queue=[...VENUES];
  async function worker(){while(queue.length&&my===run){
   const [id,name]=queue.shift(),c=new AbortController();controllers.push(c);states.set(id,'загрузка');status();
   const t=setTimeout(()=>c.abort(),24000);
   try{const res=await fetch(`api/orderbook?symbol=${encodeURIComponent(symbol)}&source=${id}`,{signal:c.signal});const d=await res.json();if(!res.ok)throw Error(d.error||'нет ответа');
    if(my!==run||settings.symbol!==symbol)return;
    if(d.symbol!==symbol||d.source!==id||!d.bids?.length||!d.asks?.length)throw Error('неверный снимок');
    books.set(id,d);states.set(id,'получено');
   }catch(e){if(my!==run)return;books.delete(id);states.set(id,e.name==='AbortError'?'нет ответа':String(e.message||'ошибка').slice(0,90));}
   finally{clearTimeout(t);controllers=controllers.filter(x=>x!==c);if(my===run){status();redraw()}}
  }}
  await Promise.all(Array.from({length:6},worker));
  if(my!==run)return;
  // Сохраняются лишь собственные дискретные наблюдения, без интерполяции и без истории до открытия.
  const all=valid(),mid=all.length?(all[0].bids[0][0]+all[0].asks[0][0])/2:0,step=mid*.0005;
  if(step>0){const bins=new Map();for(const b of all)for(const [side,rows] of [['bid',b.bids],['ask',b.asks]])for(const [p,,usd] of rows){const k=side+':'+Math.round(p/step);bins.set(k,(bins.get(k)||0)+usd)}
   samples.push({time:Date.now(),step,bins:[...bins].map(([k,v])=>{const [side,i]=k.split(':');return [side,Number(i)*step,v]})});if(samples.length>60)samples.shift();}
  status();redraw();timer=setTimeout(poll,INTERVAL);
 }
 window.bookLevelText=function(level){
  if(!active())return '';
  if(!candles?.t?.length||Date.now()>candles.t.at(-1)+tfMs()+60000)return ' · заявки: свечи устарели';
  const z=info(level);return z.seen?(z.clusters?` · крупные ≥ ${money(z.total)} (${z.seen}/${VENUES.length})`:` · крупных не видно (${z.seen}/${VENUES.length})`):' · заявки: нет покрытия';
 };
 window.bookHitAt=point=>bookHits.find(h=>point.x>=h.x-4&&point.x<=h.x+h.w+4&&point.y>=h.y-8&&point.y<=h.y+8);
 window.bookHitTip=h=>`<b>${h.c.side==='bid'?'Покупки':'Продажи'}: ${money(h.c.usd)}</b><br>Цены ${price(h.c.minPrice)} – ${price(h.c.maxPrice)}<br>Рынки: ${[...h.c.sources].map(safe).join(', ')}<br><span class="muted">Сумма видимых заявок в ценовой ячейке; не отдельный ордер и не стоп. Снимки не одновременны.</span>`;
 window.drawBookHeat=function(){
  bookHits=[];
  if(!active()||!settings.bookHeat||!candles?.t?.length)return;
  const {plotW,priceH}=box(),fresh=valid(),last=candles.c.at(-1),allLevels=(stops?.levels||[]).filter(l=>Number.isFinite(l.price)),levels=['high','low'].flatMap(side=>allLevels.filter(l=>l.side===side).sort((a,b)=>Math.abs(a.price-last)-Math.abs(b.price-last)).slice(0,settings.liqCount||Infinity)),band=Number(el('#bookBand').value)/100,min=Number(el('#bookMin').value);
  const mid=candles.c.at(-1),step=mid*.0005;if(!(step>0)||!levels.length)return;
  const clusters=largeBookClusters(fresh,levels,band,min,step),now=xOfTime(Date.now());
  g.save();
  // Значения относятся к ценовой ячейке L2 и показаны прямо у её отметки.
  // Разводим подписи по вертикали, тонкая линия связывает их с точной ценой.
  const visible=clusters.map(c=>({...c,y:yOf(c.price)})).filter(c=>c.y>=0&&c.y<=priceH&&now>=0&&now<=plotW).sort((a,b)=>b.usd-a.usd);
  const occupied=[],fontHeight=15, overlay=el('#overlay').getBoundingClientRect(), canvasBox=canvas.getBoundingClientRect(), minY=Math.max(12,overlay.bottom-canvasBox.top+8), maxY=priceH-8;
  g.font='bold 11px system-ui, sans-serif';g.textAlign='left';g.textBaseline='middle';
  for(const c of visible){
   let labelY=Math.max(minY,Math.min(maxY,c.y));
   if(occupied.some(y=>Math.abs(y-labelY)<fontHeight)){
    let found=null;for(let d=fontHeight;d<priceH;d+=fontHeight){for(const y of [labelY-d,labelY+d])if(y>=minY&&y<=maxY&&!occupied.some(q=>Math.abs(q-y)<fontHeight)){found=y;break}if(found!==null)break}
    if(found===null)continue;labelY=found;
   }
   occupied.push(labelY);
   const text=money(c.usd),color=c.side==='bid'?'#44d3ad':'#ff7d91',w=g.measureText(text).width;
   const labelX=Math.min(plotW-w-8,Math.max(3,now+10));
   g.strokeStyle=color;g.lineWidth=1;g.setLineDash([]);g.beginPath();g.moveTo(now,c.y);g.lineTo(labelX-3,labelY);g.stroke();
   g.fillStyle=color;g.fillRect(now-3,c.y-2,6,4);
   g.fillStyle='rgba(17,20,28,.9)';g.fillRect(labelX-3,labelY-7,w+6,14);
   g.fillStyle=color;g.fillText(text,labelX,labelY);
   bookHits.push({x:labelX,y:labelY,w,c});
  }
  g.restore();
 };
 window.resetUnifiedBooks=reset;
 el('#bookOn').checked=!!settings.bookHeat;
 el('#bookOn').addEventListener('change',()=>{settings.bookHeat=el('#bookOn').checked;save('settings',settings);settingsChanged();reset()});
 el('#bookBand').value=String(settings.bookBand);el('#bookMin').value=String(settings.bookMin);
 for(const id of ['bookBand','bookMin'])el('#'+id).addEventListener('change',()=>{settings[id]=Number(el('#'+id).value);save('settings',settings);status();redraw()});
 setInterval(()=>{if(settings.symbol!==ctx)reset();else if(active()&&candles?.t?.length){status();redraw()}},3000);
 reset();
})();
