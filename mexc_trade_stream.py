"""Временный буфер публичного WS MEXC; в профиль попадает только после сверки.

Ни соединение, ни ID не считаются доказательством полного потока. При переполнении
или конфликте ID буфер отбрасывается; после переподключения начальная минута срезается.
"""
import json, threading, time
import engine

_lock=threading.Lock()
_streams={}
MAX_ROWS=100000
TTL=300

class Buffer:
 def __init__(self):
  self.start=0;self.rows={};self.bad=False
 def reset(self,now):
  self.start=(int(now)//60000+1)*60000;self.rows={};self.bad=False
 def ingest(self,message,symbol):
  if message.get('channel')!='push.deal' or message.get('symbol')!=symbol:return
  values=message.get('data')
  if isinstance(values,dict):values=[values]
  if not isinstance(values,list):self.bad=True;return
  for x in values:
   try:
    ident=str(x['i']);t=int(x['t']);p=float(x['p']);v=float(x['v']);side=x['T']
    if not ident.isdigit() or t<=0 or p<=0 or v<=0 or side not in (1,2):raise ValueError()
    row={'i':ident,'t':t,'p':p,'v':v,'T':side}
   except (KeyError,TypeError,ValueError,OverflowError):self.bad=True;return
   if t<self.start:continue
   prior=self.rows.get(ident)
   if prior is not None and prior!=row:self.bad=True;return
   self.rows[ident]=row
   if len(self.rows)>MAX_ROWS:self.bad=True;return
 def snapshot(self):
  return [] if self.bad else list(self.rows.values())

def start(symbol):
 engine.split_symbol(symbol)
 with _lock:
  state=_streams.get(symbol)
  if state:
   state['expires']=time.monotonic()+TTL;return
  if len(_streams)>=8:return
  state={'expires':time.monotonic()+TTL,'buffer':Buffer()};_streams[symbol]=state
 threading.Thread(target=_run,args=(symbol,state),daemon=True,name='mexc-trades-'+symbol).start()
 threading.Thread(target=_validate,args=(symbol,state),daemon=True,name='mexc-check-'+symbol).start()

def snapshot(symbol):
 with _lock:
  state=_streams.get(symbol)
  return state['buffer'].snapshot() if state else []

def snapshot_info(symbol):
 with _lock:
  state=_streams.get(symbol)
  return (state['buffer'].snapshot(),state['buffer'].start) if state else ([],0)

def _run(symbol,state):
 base,_=engine.split_symbol(symbol);inst=base+'_USDT'
 try:
  import websocket
  while time.monotonic()<state['expires']:
   ws=None
   try:
    ws=websocket.create_connection('wss://contract.mexc.com/edge',timeout=5)
    ws.send(json.dumps({'method':'sub.deal','param':{'symbol':inst,'compress':False}}))
    with _lock:state['buffer'].reset(time.time()*1000)
    ping=time.monotonic()
    while time.monotonic()<state['expires']:
     if time.monotonic()-ping>=15:ws.send(json.dumps({'method':'ping'}));ping=time.monotonic()
     try:raw=ws.recv()
     except websocket.WebSocketTimeoutException:continue
     if not raw:break
     try:message=json.loads(raw)
     except (ValueError,TypeError):break
     with _lock:
      state['buffer'].ingest(message,inst)
      if state['buffer'].bad:break
   except Exception as err:print(f'MEXC WS {symbol}: {err}',flush=True)
   finally:
    if ws:
     try:ws.close()
     except Exception:pass
   with _lock:state['buffer'].reset(time.time()*1000)
   time.sleep(5)
 finally:
  with _lock:
   if _streams.get(symbol) is state:del _streams[symbol]


def _validate(symbol,state):
 # Отдельный поток: сетевой запрос свечей не должен блокировать приём сделок.
 while time.monotonic()<state['expires']:
  time.sleep(30)
  if time.monotonic()>=state['expires']:break
  try:
   import mexc_futures_recent, verified_minutes
   verified_minutes.store('mexc_fut',symbol,mexc_futures_recent._cached(symbol))
  except Exception as err:print(f'MEXC проверка минут {symbol}: {err}',flush=True)
