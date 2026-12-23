"""Bybit V5 kline: исторические и текущие свечи USDT spot/linear."""
import json
import time
from urllib.request import Request, urlopen
from urllib.parse import urlencode
from urllib.error import HTTPError, URLError

INTERVALS = {1:'1',5:'5',15:'15',60:'60',240:'240',1440:'D'}


def candles(symbol, tf, start, end, src):
    if src not in ('bybit_spot','bybit_fut') or tf not in INTERVALS:
        raise ValueError('Неподдерживаемый рынок или таймфрейм Bybit')
    import engine
    engine.split_symbol(symbol)
    if not symbol.endswith('USDT'): raise ValueError('Нужна пара к USDT')
    width=tf*60000; start=(int(start)//width)*width; end=int(end)
    category='spot' if src=='bybit_spot' else 'linear'
    output=[]
    # Независимые, не пересекающиеся окна до 1000 свечей: Bybit возвращает их в обратном порядке.
    while start<=end:
        stop=min(end,start+1000*width-1)
        q=urlencode({'category':category,'symbol':symbol,'interval':INTERVALS[tf], 'start':start,'end':stop,'limit':1000})
        req=Request('https://api.bybit.com/v5/market/kline?'+q,headers={'User-Agent':'MarketViewer/1.0'})
        try:
            with urlopen(req,timeout=20) as response: data=json.load(response)
        except HTTPError as err:
            raise ValueError(f'Bybit API вернул HTTP {err.code} для расположения сервера') from err
        except (URLError, TimeoutError) as err:
            raise ValueError('Не удалось получить свечи Bybit') from err
        if data.get('retCode') != 0: raise ValueError('Bybit: '+str(data.get('retMsg','ошибка API')))
        result=data.get('result',{})
        if result.get('symbol')!=symbol or result.get('category')!=category or not isinstance(result.get('list'),list):
            raise ValueError('Неверный ответ Bybit')
        seen=set()
        for row in result['list']:
            t=int(row[0])
            if not start<=t<=stop or t in seen or t%width: raise ValueError('Неверное время или повтор свечи Bybit')
            seen.add(t)
            output.append((t,*[float(row[i]) for i in (1,2,3,4,6)]))
        start=stop+1
    output.sort(key=lambda r:r[0])
    if not output: raise ValueError('Bybit не вернул свечи для выбранной пары и рынка')
    return {'t':[x[0] for x in output], 'o':[x[1] for x in output], 'h':[x[2] for x in output],
            'l':[x[3] for x in output], 'c':[x[4] for x in output], 'v':[x[5] for x in output],
            'b':[None]*len(output), 'oi':[None]*len(output), 'updated':int(time.time()*1000)}
