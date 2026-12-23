"""Публичный ограниченный снимок видимых лимитных заявок, не стопов."""
import math,time
import engine
from derivatives import _request

def _rows(rows, multiplier, descending):
    if not isinstance(rows,list) or not rows: raise ValueError('Биржа не вернула стороны стакана')
    out=[];previous=None
    for row in rows:
        try:p=float(row[0]);q=float(row[1])*multiplier
        except (ValueError,TypeError,IndexError) as e:raise ValueError('Неверная строка стакана') from e
        if not math.isfinite(p*q) or p<=0 or q<=0:raise ValueError('Неверный объём стакана')
        if previous is not None and (p>=previous if descending else p<=previous):raise ValueError('Неверный порядок уровней стакана')
        out.append([p,q,p*q]);previous=p
    return out

def snapshot(symbol,source):
    base,_=engine.split_symbol(symbol)
    now=int(time.time()*1000)
    if source=='binance_spot':
        r=_request('https://data-api.binance.vision/api/v3/depth',{'symbol':symbol,'limit':5000})
        bids,asks=r.get('bids'),r.get('asks');ts=None;seq=r.get('lastUpdateId');mult=1;cap=5000;name='Binance Spot'
        if not isinstance(seq,int):raise ValueError('Binance: нет номера снимка')
    elif source in ('okx_spot','okx_fut'):
        inst=base+'-USDT'+('-SWAP' if source=='okx_fut' else '')
        mult=1
        if source=='okx_fut':
            meta=_request('https://www.okx.com/api/v5/public/instruments',{'instType':'SWAP','instId':inst})
            if meta.get('code')!='0' or len(meta.get('data',[]))!=1:raise ValueError('OKX: нет параметров контракта')
            item=meta['data'][0]
            if item.get('instId')!=inst or item.get('ctType')!='linear' or item.get('ctValCcy')!=base or item.get('settleCcy')!='USDT':raise ValueError('OKX: неподтверждённые единицы контракта')
            mult=float(item['ctVal'])*float(item['ctMult'])
            if not math.isfinite(mult) or mult<=0:raise ValueError('OKX: неверный множитель контракта')
        r=_request('https://www.okx.com/api/v5/market/books',{'instId':inst,'sz':400})
        if r.get('code')!='0' or len(r.get('data',[]))!=1:raise ValueError('OKX: стакан недоступен')
        d=r['data'][0];bids,asks=d.get('bids'),d.get('asks');ts=int(d['ts']);seq=d.get('seqId');cap=400;name='OKX '+('USDT Swap' if source=='okx_fut' else 'Spot')
        if ts<=0 or abs(ts-int(time.time()*1000))>120000:raise ValueError('OKX: устаревший снимок стакана')
    else:
        from book_sources import get
        bids,asks,ts,seq,cap,name,mult=get(symbol,source)
        if ts is not None and (ts<=0 or abs(ts-int(time.time()*1000))>120000):raise ValueError('Биржа вернула устаревший снимок стакана')
    bids=_rows(bids,mult,True);asks=_rows(asks,mult,False)
    if bids[0][0]>=asks[0][0]:raise ValueError('Биржа вернула пересечённый стакан')
    return {'symbol':symbol,'source':source,'name':name,'bids':bids,'asks':asks,'exchangeTime':ts,'received':int(time.time()*1000),'sequence':seq,'limit':cap,'unit':'base','contractMultiplier':mult}
