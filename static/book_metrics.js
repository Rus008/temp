'use strict';
// Суммирует только видимые заявки указанной стороны; отсутствие глубины не равно нулю.
function bookBehind(book, level, band) {
  if (!book || !level || !Number.isFinite(level.price) || level.price<=0 || !Number.isFinite(band) || band<=0) return null;
  const high=level.side==='high'; if(!high && level.side!=='low')return null;
  const rows=high?book.asks:book.bids; if(!Array.isArray(rows)||!rows.length)return null;
  if(!book.bids?.length||!book.asks?.length)return null;
  const mid=(book.bids[0][0]+book.asks[0][0])/2;
  const crossed=high?level.price<=mid:level.price>=mid;
  const lo=high?level.price:level.price*(1-band), hi=high?level.price*(1+band):level.price;
  const edge=rows[rows.length-1][0], complete=high?hi<=edge:lo>=edge;
  const visible=high?lo<=edge:hi>=edge;
  let sum=0,count=0;
  for(const [p,,usd] of rows)if(p>=lo && p<=hi){sum+=usd;count++}
  return {sum,count,complete,visible,crossed,lo,hi,edge};
}
function aggregateBookBehind(books,level,band) {
  let total=0,seen=0,complete=0,crossed=0;const parts=[];
  for(const b of books){const z=bookBehind(b,level,band);if(!z)continue;if(z.crossed){crossed++;continue}if(!z.visible)continue;
    seen++;if(z.complete)complete++;total+=z.sum;parts.push({name:b.name,sum:z.sum,complete:z.complete});
  }
  return {total,seen,complete,crossed,parts};
}
// Скопления — сумма видимых ценовых уровней, не отдельные приказы (L2 не раскрывает их число).
function largeBookClusters(books,levels,band,minUsd,step){
 if(!(step>0)||!(band>0)||!(minUsd>0))return [];
 const bins=new Map();
 for(const b of books)for(const [side,rows] of [['bid',b.bids||[]],['ask',b.asks||[]]])for(const [p,,usd] of rows){
  if(!Number.isFinite(p)||!Number.isFinite(usd)||usd<=0)continue;
  const center=b.bids?.length&&b.asks?.length?(b.bids[0][0]+b.asks[0][0])/2:null;
  const matches=levels.filter(l=>l.side===(side==='ask'?'high':'low') && (center===null || (side==='ask'?l.price>center:l.price<center)) && (side==='ask'?p>=l.price&&p<=l.price*(1+band):p<=l.price&&p>=l.price*(1-band)));
  if(!matches.length)continue;
  const k=side+':'+Math.round(p/step);let v=bins.get(k);if(!v){v={side,price:Math.round(p/step)*step,usd:0,levels:new Set(),sources:new Set(),minPrice:p,maxPrice:p};bins.set(k,v)}v.usd+=usd;v.minPrice=Math.min(v.minPrice,p);v.maxPrice=Math.max(v.maxPrice,p);v.sources.add(b.name||b.source||'биржа');for(const l of matches)v.levels.add(l);
 }
 return [...bins.values()].filter(x=>x.usd>=minUsd);
}
if(typeof module!=='undefined')module.exports={bookBehind,aggregateBookBehind,largeBookClusters};
