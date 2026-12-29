#!/usr/bin/env python3
"""課表通知，由 GitHub Actions 執行。只用 Python 標準函式庫。
每天早上 6 點的通知由 Cloudflare 傳（worker/worker.js），這裡是備用：6:10 以後還沒傳才補傳。
新增小考和功課的確認、手動測試也是這裡傳的。
有設定 LINE_TOKEN 就傳到 LINE，否則傳到 ntfy。

  python3 notify.py                       排定今天早上 6 點的通知
  python3 notify.py --test                立刻送出一則測試通知
  python3 notify.py --added               剛新增小考或功課，送出確認
  python3 notify.py --preview 2027-02-22  只印出某天的內容
"""
import argparse
import datetime as dt
import json
import os
import re
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path

SEND_AT = dt.time(6, 0)      # 通知時間（台北）
BACKUP_AT = dt.time(6, 10)   # Cloudflare 沒傳的話，這時候補傳
GIVE_UP = dt.time(12, 0)     # GitHub 延遲到中午以後就不補送
COUNTDOWN_DAYS = 14          # 大考幾天前開始倒數
TAIPEI = dt.timezone(dt.timedelta(hours=8))
WEEKDAYS = "一二三四五六日"
LINE = os.environ.get("LINE_API", "https://api.line.me")
NTFY = os.environ.get("NTFY_SERVER", "https://ntfy.sh")
REPO = os.environ.get("GITHUB_REPOSITORY", "")


def request(url, data=None, token=None, extra=None):
    headers = {"User-Agent": "csie-timetable", **(extra or {})}
    if data is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(data).encode()
    if token:
        headers["Authorization"] = "Bearer " + token
    for attempt in range(4):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, data, headers), timeout=30) as r:
                return r.read().decode()
        except urllib.error.HTTPError as e:
            if attempt == 3 or (e.code != 429 and e.code < 500):
                raise
        except urllib.error.URLError:
            if attempt == 3:
                raise
        time.sleep(float(os.environ.get("RETRY_SECONDS", "20")) * (attempt + 1))


def github(path):
    api = os.environ.get("GITHUB_API_URL", "https://api.github.com")
    return json.loads(request(f"{api}/repos/{REPO}{path}", token=os.environ.get("GITHUB_TOKEN")))


CHANGES = ("停課", "補課", "換教室")  # 在 LINE 跟 AI 說的課程異動，整天停課的科目寫「全部課程」


# ---------- 小考：專案主人開的 issue ----------
def parse_quiz(issue):
    if "pull_request" in issue:
        return None
    if issue["user"]["login"].lower() != REPO.split("/")[0].lower():
        return None  # 專案是公開的，別人開的 issue 不算
    field = dict(re.findall(r"^(科目|類型|日期|範圍|繳交|內容|停課|補課|換教室|直到|時間|教室|備註)[：:][ \t]*(.*?)\s*$", issue["body"] or "", re.M))
    hw = bool(field.get("繳交"))  # 有「繳交」的是功課，有 CHANGES 的是課程異動，其他是小考
    change = next((k for k in CHANGES if field.get(k)), None)
    try:
        day = dt.date.fromisoformat(field.get(change) or field.get("繳交") or field.get("日期", ""))
    except ValueError:
        return None
    if not field.get("科目"):
        return None
    if change:
        q = {"kind": change, "course": field["科目"], "date": day.isoformat(), "hw": False, "change": True,
             "room": field.get("教室", ""), "time": field.get("時間", ""), "number": issue["number"]}
        try:
            q["until"] = dt.date.fromisoformat(field.get("直到", "")).isoformat()
        except ValueError:
            q["until"] = q["date"]
        if change == "補課" and not re.fullmatch(r"([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d", q["time"]):
            return None
        return q if change != "換教室" or q["room"] else None
    kind = "功課" if hw else field.get("類型") if field.get("類型") in ("期中考", "期末考") else "小考"
    return {"kind": kind, "course": field["科目"], "date": day.isoformat(), "note": field.get("內容" if hw else "範圍", ""), "hw": hw, "change": False}


def quizzes():
    issues = github("/issues?state=open&per_page=100")
    return [q for q in map(parse_quiz, issues) if q]


# ---------- 通知內容 ----------
def merge_classes(courses, weekday):
    """連續的同一門課合併成一段；第 4、5 節之間隔著午休，不合併。"""
    out = []
    for c in sorted((c for c in courses if c["day"] == weekday), key=lambda c: c["start"]):
        prev = out[-1] if out else None
        if (prev and prev["name"] == c["name"] and prev["room"] == c["room"]
                and prev["end"] + 1 == c["start"] and c["start"] != 5):
            prev["end"] = c["end"]
        else:
            out.append(dict(c))
    return out


def school_lines(data, day):
    """每天都講一下學校日程：進行中的全部，加上接下來最近的一天。"""
    now, later = [], []
    short = lambda d: f"{int(d[5:7])}/{int(d[8:])}"
    for e in sorted(data.get("events", []), key=lambda e: (e["start"], e["end"])):
        start, end = ((dt.date.fromisoformat(e[k]) - day).days for k in ("start", "end"))
        if start > 0:
            if not later or later[0][0] == e["start"]:  # 同一天開始的一起列
                left = "明天" if start == 1 else f"還有 {start} 天"
                later.append((e["start"], f"・{short(e['start'])} {e['name']}（{left}）"))
        elif end >= 0:
            if e["start"] == e["end"]:
                text = "今天"
            elif end < 2:
                text = ("今天", "明天")[end] + "最後一天"
            else:
                text = ("今天開始，" if start == 0 else "") + f"到 {short(e['end'])}，還有 {end} 天"
            now.append(f"・{e['name']}（{text}）")
    return now + [t for _, t in later]


def new_room(quiz_list, day, name, room):
    """換教室：只有那天，或從那天起每週同一天。有好幾筆時，用日期最近的。"""
    iso = day.isoformat()
    hits = [q for q in quiz_list if q["kind"] == "換教室" and q["course"] == name and q["date"] <= iso <= q["until"]
            and dt.date.fromisoformat(q["date"]).weekday() == day.weekday()]
    return max(hits, key=lambda q: (q["date"], q["number"]))["room"] + "（換教室）" if hits else room


def build_message(data, quiz_list, day):
    """回傳 (標題, 內容, 是否值得通知)。"""
    iso, tomorrow = day.isoformat(), (day + dt.timedelta(days=1)).isoformat()
    periods = {p["n"]: p for p in data["periods"]}
    holiday = next((h["name"] for h in data["holidays"] if h["date"] == iso), None)
    term = next((t["name"] for t in data["terms"] if t["start"] <= iso <= t["end"]), None)
    courses = [c for c in data["courses"] if c["term"] == term]  # 每學期各用各的課表
    classes = merge_classes(courses, day.isoweekday()) if not holiday else []
    slots = []  # (開始, 結束, 時間文字, 課名, 教室和老師)
    for c in classes:
        a, b = periods[c["start"]]["start"], periods[c["end"]]["end"]
        nums = f"第 {c['start']} 節" if c["start"] == c["end"] else f"第 {c['start']}-{c['end']} 節"
        info = [new_room(quiz_list, day, c["name"], c["room"]), c["teacher"] + "老師" if c.get("teacher") else ""]
        slots.append((a, b, f"{a}-{b}" if a and b else nums, c["name"], info))  # 還沒填時間的節次，改寫第幾節
    makeups = [{"name": q["course"] + "補課", "room": q["room"], "date": q["date"], "start": q["time"][:5], "end": q["time"][6:]}
               for q in quiz_list if q["kind"] == "補課"]
    for x in data.get("extras", []) + makeups:  # 只上這一天的課
        if x["date"] == iso:
            slots.append((x["start"], x["end"], f"{x['start']}-{x['end']}", x["name"], [new_room(quiz_list, day, x["name"], x["room"]), "只有今天"]))
    offs = {q["course"] for q in quiz_list if q["kind"] == "停課" and q["date"] == iso}
    off = list(dict.fromkeys(s[3] for s in slots if s[3] in offs or "全部課程" in offs))
    slots = [s for s in slots if s[3] not in off]
    if all(s[0] for s in slots):
        slots.sort(key=lambda s: s[0])
    lines = []
    for _, _, time_text, name, info in slots:  # 一門課兩行，手機上比較不會折行
        lines.append(f"{time_text} {name}")
        if any(info):
            lines.append("　" + " ".join(filter(None, info)))
    if off:
        lines.append("停課：" + "、".join(off))

    alerts, worth = [], bool(lines)
    for label, when in (("今天", iso), ("明天", tomorrow)):
        for q in quiz_list:
            if q["date"] == when and not q["change"]:
                note = q["note"] if q["hw"] else q["note"].removesuffix(q["kind"]).strip()  # 前面已經寫了期末考，不重複
                alerts.append(f"{label}{'要交' if q['hw'] else q['kind']}：{q['course']}" + (f"（{note}）" if note else ""))
                worth = True
    for e in sorted(data["exams"], key=lambda e: e["start"]):
        left = (dt.date.fromisoformat(e["start"]) - day).days
        if e["start"] <= iso <= e["end"]:
            alerts.append(f"{e['name']}進行中，到 {e['end'][5:].replace('-', '/')}")
            worth = True
        elif 0 < left <= COUNTDOWN_DAYS:
            alerts.append(f"{e['name']}還有 {left} 天")
            worth = worth or left in (1, 3, 7, 14)
    school = school_lines(data, day)

    # 最重要的放前面：手機跳出通知時只看得到開頭幾行
    title = f"{day.month}/{day.day}（{WEEKDAYS[day.weekday()]}）："
    if slots:
        title += f"{len(slots)} 門課"
        if all(s[0] and s[1] for s in slots):
            title += f"，{slots[0][0]} 到 {max(s[1] for s in slots)}"
    else:
        title += f"放假，{holiday}" if holiday else "今天沒有課"
    parts = [("考試和功課", alerts), ("今天的課", lines), ("學校行事曆", school)]
    body = "\n\n".join([f"【{name}】\n" + "\n".join(rows) for name, rows in parts if rows] + ["看清單或新增考試、功課："])
    return title, body, worth or bool(school)  # 有學校日程就每天都傳，放假也一樣


# ---------- 送出 ----------
def page_url():
    owner, name = REPO.split("/")
    return f"https://{owner.lower()}.github.io/{name}/#exam"


def send_line(title, body, key):
    """傳給官方帳號的所有好友。同一個 key 重複送，LINE 會回 409 而不會再傳一次。"""
    text = f"{title}\n\n{body}\n{page_url()}"
    try:
        request(f"{LINE}/v2/bot/message/broadcast", {"messages": [{"type": "text", "text": text}]},
                os.environ["LINE_TOKEN"], {"X-Line-Retry-Key": str(key)})
    except urllib.error.HTTPError as e:
        if e.code != 409:
            raise
        return "這則 LINE 通知已經傳過了"
    return "通知已傳到 LINE"


def send_ntfy(title, body, at=None):
    payload = {"topic": os.environ["NTFY_TOPIC"], "title": title, "message": body,
               "tags": ["books"], "click": page_url()}
    if at:
        payload["delay"] = str(int(at.timestamp()))
    request(NTFY, payload, os.environ.get("NTFY_TOKEN"))


def already_sent(title):
    """同一天會執行好幾次以防漏掉；ntfy 上已經有今天的通知就不再送。"""
    url = f"{NTFY}/{os.environ['NTFY_TOPIC']}/json?poll=1&since=12h&scheduled=1"
    rows = request(url, token=os.environ.get("NTFY_TOKEN")).splitlines()
    day = title.split("：")[0] + "："
    return any(json.loads(r).get("title", "").startswith(day) for r in rows if r.strip())


def expiry_warning(now):
    """公開專案 60 天沒有新的提交，GitHub 會停掉排程，所以提前提醒。"""
    pushed = dt.datetime.fromisoformat(github("")["pushed_at"].replace("Z", "+00:00"))
    idle = (now - pushed).days
    if idle < 50:
        return ""
    return f"\n\n備用通知和新增後的確認，約 {max(0, 60 - idle)} 天後會停止。打開課表的「後台」，按「延長備用通知」就好。"


def cloudflare_sent(now):
    """問 Cloudflare 今天傳過了沒。問不到就當作沒有，同一個編號 LINE 也不會重複傳。"""
    url = os.environ.get("WORKER_URL")
    try:
        return bool(url) and request(url + "/sent").strip() == now.date().isoformat()
    except (OSError, ValueError):
        return False


def daily(data, now):
    if now.time() >= GIVE_UP:
        return "已經過了中午，不補送"
    title, body, worth = build_message(data, quizzes(), now.date())
    warning = expiry_warning(now)
    if not worth and not warning:
        return "今天沒課也沒考試，不送通知"
    at = dt.datetime.combine(now.date(), BACKUP_AT if os.environ.get("LINE_TOKEN") else SEND_AT, TAIPEI)
    if os.environ.get("LINE_TOKEN"):
        # LINE 不能預約，所以先等到 6:10，再讀一次最新的小考
        time.sleep(max(0, (at - now).total_seconds()))
        if cloudflare_sent(now):
            return "Cloudflare 已經傳過了，不用補傳"
        title, body, _ = build_message(data, quizzes(), now.date())
        key = uuid.uuid5(uuid.NAMESPACE_URL, f"{REPO}/{now.date()}")
        return send_line(title, body + warning, key)
    if already_sent(title):
        return "今天的通知已經排好了"
    # ntfy 的預約至少要 10 秒以後，快到 6 點或已經過了就直接送
    send_ntfy(title, body + warning, at if at - now > dt.timedelta(minutes=1) else None)
    return "通知已送到 ntfy"


def added(issue, now):
    """新增小考或功課後的確認訊息。"""
    q = parse_quiz(issue)
    if not q or q["change"]:  # 停課、補課、換教室是在 LINE 聊天室記的，那裡已經回覆過了
        return "不是小考或功課，不送確認"
    day = dt.date.fromisoformat(q["date"])
    kind, (when, what) = q["kind"], ("繳交", "內容") if q["hw"] else ("日期", "範圍")
    lines = [f"科目：{q['course']}", f"{when}：{day.month}/{day.day}（{WEEKDAYS[day.weekday()]}）"]
    if q["note"]:
        lines.append(f"{what}：{q['note']}")
    remind = [d for d in (day - dt.timedelta(days=1), day) if dt.datetime.combine(d, SEND_AT, TAIPEI) > now]
    if remind:
        lines += ["", "提醒：" + "、".join(f"{d.month}/{d.day}" for d in remind) + " 早上 6 點"]
    else:
        lines += ["", "提醒時間已經過了，不會再提醒。日期填錯的話，請移除後重新新增。"]
    title, body = f"已新增{kind}", "\n".join(lines)
    if os.environ.get("LINE_TOKEN"):
        return send_line(title, body, uuid.uuid5(uuid.NAMESPACE_URL, f"{REPO}/issues/{issue['number']}"))
    send_ntfy(title, body)
    return "確認已送到 ntfy"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--test", action="store_true")
    ap.add_argument("--added", action="store_true")
    ap.add_argument("--preview", metavar="YYYY-MM-DD")
    a = ap.parse_args()
    data = json.loads((Path(__file__).parent / "data.json").read_text(encoding="utf-8"))
    now = dt.datetime.now(TAIPEI)
    if a.preview:
        title, body, worth = build_message(data, [], dt.date.fromisoformat(a.preview))
        print(title, body, "" if worth else "（這天不會通知）", sep="\n")
        return
    if not (os.environ.get("LINE_TOKEN") or os.environ.get("NTFY_TOPIC")):
        raise SystemExit("還沒設定 LINE_TOKEN 或 NTFY_TOPIC：到專案 Settings → Secrets and variables → Actions 新增")
    if a.added:
        event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text(encoding="utf-8"))
        print(added(event["issue"], now))
    elif a.test:
        title, body, _ = build_message(data, quizzes(), now.date())
        if os.environ.get("LINE_TOKEN"):
            print(send_line("測試｜" + title, body, uuid.uuid4()))
        else:
            send_ntfy("測試｜" + title, body)
            print("測試通知已送到 ntfy")
    else:
        print(daily(data, now))


if __name__ == "__main__":
    main()
