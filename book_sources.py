"""Публичные снимки стаканов: адаптеры бирж и контроль единиц контрактов."""
import json
import math
import time
import engine
from derivatives import _request


def _ws_snapshot(symbol, source):
    import websocket
    if source == 'binance_fut':
        url=f'wss://fstream.binance.com/public/ws/{symbol.lower()}@depth20@500ms'
        subscription=None
    else:
        market='spot' if source=='bybit_spot' else 'linear'
        url=f'wss://stream.bybit.com/v5/public/{market}'
        subscription={'op':'subscribe','args':[f'orderbook.1000.{symbol}']}
    ws=websocket.create_connection(url, timeout=8)
    try:
        if subscription: ws.send(json.dumps(subscription))
        for _ in range(12):
            msg=json.loads(ws.recv())
            if source=='binance_fut' and msg.get('e')=='depthUpdate' and msg.get('s')==symbol:
                return msg['b'],msg['a'],int(msg['E']),msg.get('u'),20,'Binance USDT Futures · WS'
            if subscription and msg.get('topic')==subscription['args'][0] and msg.get('type')=='snapshot':
                d=msg['data']
                if d.get('s')!=symbol: raise ValueError('Bybit: неверный инструмент')
                return d['b'],d['a'],int(msg['ts']),d.get('u'),1000,'Bybit '+('Spot' if source=='bybit_spot' else 'USDT Futures')+' · WS'
            if msg.get('success') is False: raise ValueError('Биржа отклонила подписку: '+str(msg.get('ret_msg','')))
        raise ValueError('Биржа не прислала снимок стакана')
    finally:
        ws.close()


def get(symbol, source):
    base,_=engine.split_symbol(symbol)
    mult=1.0; ts=None; seq=None; cap=100; name=source
    if source in ('binance_fut','bybit_spot','bybit_fut'):
        b,a,ts,seq,cap,name=_ws_snapshot(symbol,source)
    elif source in ('gate_spot','gate_fut'):
        inst=base+'_USDT'; future=source=='gate_fut'
        if future:
            meta=_request('https://api.gateio.ws/api/v4/futures/usdt/contracts/'+inst,{})
            if meta.get('name')!=inst or meta.get('type') not in ('direct',):raise ValueError('Gate: неподтверждённый контракт')
            mult=float(meta['quanto_multiplier'])
        url='https://api.gateio.ws/api/v4/'+('futures/usdt/order_book' if future else 'spot/order_book')
        params={'contract' if future else 'currency_pair':inst,'limit':100,'with_id':'true'}
        r=_request(url,params);b=r['bids'];a=r['asks'];seq=r.get('id')
        if future:
            b=[[x['p'],x['s']] for x in b];a=[[x['p'],x['s']] for x in a]
            ts=int(float(r['update'])*1000) if r.get('update') else None
        else: ts=int(r['update']) if r.get('update') else None
        name='Gate '+('USDT Futures' if future else 'Spot')
    elif source in ('bitget_spot','bitget_fut'):
        future=source=='bitget_fut'
        r=_request('https://api.bitget.com/api/v3/market/orderbook',{'symbol':symbol,'category':'USDT-FUTURES' if future else 'SPOT','limit':1000})
        if r.get('code')!='00000':raise ValueError('Bitget: '+str(r.get('msg','ошибка')))
        d=r['data'];b=d['b'];a=d['a'];ts=int(d['ts']);cap=1000;name='Bitget '+('USDT Futures' if future else 'Spot')
        # У некоторых Spot-пар Bitget добавляет в самом конце bid фиктивный нулевой ценовой уровень.
        # Он не является исполнимой ценой; убираем только этот конечный sentinel, все прочие аномалии отклоняются.
        if not future and b and float(b[-1][0])==0: b=b[:-1]
    elif source in ('mexc_spot','mexc_fut'):
        future=source=='mexc_fut';inst=base+'_USDT'
        if future:
            meta=_request('https://contract.mexc.com/api/v1/contract/detail',{'symbol':inst})
            d=meta.get('data') or {}
            if not meta.get('success') or d.get('symbol')!=inst or d.get('baseCoin')!=base or d.get('settleCoin')!='USDT':raise ValueError('MEXC: неподтверждённый контракт')
            mult=float(d['contractSize']);r=_request('https://contract.mexc.com/api/v1/contract/depth/'+inst,{'limit':100})
            if not r.get('success'):raise ValueError('MEXC: стакан недоступен')
            d=r['data'];b=d['bids'];a=d['asks'];ts=int(d['timestamp']);seq=d.get('version')
        else:
            r=_request('https://api.mexc.com/api/v3/depth',{'symbol':symbol,'limit':5000});b=r['bids'];a=r['asks'];cap=5000;seq=r.get('lastUpdateId');ts=int(r['timestamp']) if r.get('timestamp') else None
        name='MEXC '+('USDT Futures' if future else 'Spot')
    elif source in ('htx_spot','htx_fut'):
        future=source=='htx_fut';inst=base+'-USDT'
        if future:
            meta=_request('https://api.hbdm.com/linear-swap-api/v1/swap_contract_info',{'contract_code':inst})
            rows=meta.get('data') or []
            if meta.get('status')!='ok' or len(rows)!=1 or rows[0].get('contract_code')!=inst:raise ValueError('HTX: неподтверждённый контракт')
            mult=float(rows[0]['contract_size']);r=_request('https://api.hbdm.com/linear-swap-ex/market/depth',{'contract_code':inst,'type':'step0'})
        else:r=_request('https://api.huobi.pro/market/depth',{'symbol':symbol.lower(),'type':'step0'})
        if r.get('status')!='ok':raise ValueError('HTX: стакан недоступен')
        d=r['tick'];b=d['bids'];a=d['asks'];ts=int(d.get('ts') or r['ts']);seq=d.get('version');cap=150;name='HTX '+('USDT Futures' if future else 'Spot')
    elif source=='kraken_spot':
        r=_request('https://api.kraken.com/0/public/Depth',{'pair':symbol,'count':500})
        if r.get('error') or len(r.get('result',{}))!=1:raise ValueError('Kraken: нет USDT стакана для пары')
        d=next(iter(r['result'].values()));b=d['bids'];a=d['asks'];cap=500;name='Kraken Spot'
    elif source=='coinbase_spot':
        r=_request('https://api.exchange.coinbase.com/products/'+base+'-USDT/book',{'level':2})
        b=r['bids'][:5000];a=r['asks'][:5000];seq=r.get('sequence');cap=5000;name='Coinbase Spot'
    else:raise ValueError('Неизвестный источник стакана')
    if not math.isfinite(mult) or mult<=0:raise ValueError('Неверный множитель контракта')
    return b,a,ts,seq,cap,name,mult
