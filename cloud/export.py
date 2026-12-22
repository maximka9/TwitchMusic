"""Read-only, repeatable import. Write a private SQL file outside version control."""
import sqlite3,os,json,sys
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from music import initial,defaults,widget
if len(sys.argv) != 2:
    raise SystemExit("Usage: python cloud/export.py build/import.local.sql")
out = Path(sys.argv[1])
out.parent.mkdir(parents=True, exist_ok=True)
sys.stdout = out.open("x", encoding="utf-8")
path=Path(os.environ["LOCALAPPDATA"])/"CAMCA Music"/"music.db"
db=sqlite3.connect(path.as_uri()+"?mode=ro",uri=True)
db.execute("BEGIN")
s = initial()
saved = json.loads(db.execute("SELECT data FROM settings WHERE id=1").fetchone()[0])
s.update({key: saved[key] for key in s if key in saved})
assert s["account"]["id"].isdigit() and s["rewardId"] and s["client"]
s.update(paused=True,cache={},recent=[],moderators=[],revision=1,active=False)
s["cfg"]=defaults|s["cfg"]|dict(accepting=False)
s["widget"]=widget|s["widget"]
history=list(reversed(s.pop("history")))+[json.loads(row[0]) for row in db.execute("SELECT data FROM history ORDER BY rowid")]
def quoted(o):
    return "'"+json.dumps(o,ensure_ascii=True,separators=(",",":")).replace("'","''")+"'"
print("INSERT OR IGNORE INTO state VALUES(1,"+quoted(s)+");")
for item in history:
    assert item["id"].isalnum()
    print("INSERT OR IGNORE INTO history(id,data) VALUES('"+item["id"]+"',"+quoted(item)+");")
db.close()
