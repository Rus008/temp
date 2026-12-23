"""Локальная история минут, независимо сверенных с биржевыми свечами.

Кэш не утверждает непрерывность между минутами и не заполняет пропуски.
"""
import json, os, sqlite3
from contextlib import closing
import engine

MINUTE = 60_000

def _connect():
    os.makedirs(engine.CACHE, exist_ok=True)
    db=sqlite3.connect(os.path.join(engine.CACHE, 'verified-minutes.sqlite3'), timeout=20)
    db.execute('PRAGMA busy_timeout=20000')
    db.execute('CREATE TABLE IF NOT EXISTS minutes (market TEXT NOT NULL, symbol TEXT NOT NULL, minute INTEGER NOT NULL, rows TEXT NOT NULL, PRIMARY KEY (market,symbol,minute))')
    return db

def store(market,symbol,verified):
    if not verified:return
    entries=[]
    for m, rows in verified.items():
        if not isinstance(m,int) or m%MINUTE or not isinstance(rows,list):raise ValueError('Неверная проверенная минута')
        entries.append((market,symbol,m,json.dumps(rows,separators=(',',':'),allow_nan=False)))
    with closing(_connect()) as db:
        with db:db.executemany('INSERT INTO minutes VALUES (?,?,?,?) ON CONFLICT(market,symbol,minute) DO UPDATE SET rows=excluded.rows',entries)

def read(market,symbol,start,end):
    with closing(_connect()) as db:
        rows=db.execute('SELECT minute,rows FROM minutes WHERE market=? AND symbol=? AND minute>=? AND minute<? ORDER BY minute',(market,symbol,start,end)).fetchall()
    return {int(m):json.loads(data) for m,data in rows if m+MINUTE<=end}
