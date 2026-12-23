'use strict';
// Дополнительные 24ч тикеры — только справочные, не сделки профиля.
let venuesRun=0, venuesTimer=null;
async function reloadVenues() {
  const run=++venuesRun, symbol=settings.symbol, panel=document.querySelector('#venuePanel');
  clearTimeout(venuesTimer);
  if(!panel.open) return;
  const status=document.querySelector('#venueStatus'), table=document.querySelector('#venueTable');
  status.textContent=`Загружаю ${symbol}…`;table.textContent='';
  try {
    const response=await fetch(`api/venues?symbol=${encodeURIComponent(symbol)}`),data=await response.json();
    if(run!==venuesRun)return;
    if(!response.ok)throw Error(data.error||'Нет ответа');
    status.textContent=`${data.symbol} · спот · обновлено ${new Date(data.updated).toLocaleTimeString('ru-RU')}`;
    table.innerHTML='<table><tr><th>Биржа</th><th>Цена USDT</th><th>Оборот 24ч USDT</th></tr>'+data.venues.map(v=>`<tr><td>${v.name}</td><td>${v.state==='ok'?price(v.price):'—'}</td><td>${v.state==='ok'?`${v.approx?'≈':''}${num(v.turnover,0)}`:v.state}</td></tr>`).join('')+'</table>';
  } catch(e) { if(run===venuesRun)status.textContent='Не удалось загрузить: '+e.message; }
  if(run===venuesRun && panel.open) venuesTimer=setTimeout(reloadVenues,30000);
}
document.querySelector('#venuePanel').addEventListener('toggle', reloadVenues);
