// LINE 上的課表 AI 和每天早上 6 點的通知，跑在 Cloudflare Workers 免費版。
// 通知的時間在 wrangler.jsonc 的 crons，內容在下面的 notice()。
// 課表和日期都由程式算好，AI 只負責聽懂問題和回答；新增、修改、移除前一定先問過本人。

// ========== 想改 AI 的個性或模型，改這裡 ==========
const STYLE = '用繁體中文，像同學聊天一樣簡短，最多五行。不要用 Markdown 符號。';
// 第一個失敗就換第二個。後面是每一百萬個 token 的點數：[讀進去的, 寫出來的]，換模型時要一起改
// 查費率：https://developers.cloudflare.com/workers-ai/platform/pricing/
const MODELS = { '@cf/google/gemma-4-26b-a4b-it': [9091, 27273], '@cf/zai-org/glm-4.7-flash': [5500, 36400] };
const FREE = 10000; // 每天免費的點數，台北早上 8 點重新計算
const DAYS_AHEAD = 21; // 給 AI 看未來幾天
const THINK = true; // 讓 AI 先想再回答：比較聰明，但比較慢、點數用得多
const REMEMBER = 6; // 記得最近幾次對話，超過 30 分鐘就忘掉
// ==================================================

const LINE = 'https://api.line.me';
const W = '日一二三四五六';
const HELP = '你可以這樣問我：\n・明天有什麼課？\n・星期三第一節在哪間教室？\n・微積分是哪個老師？\n・最近有什麼考試？\n・什麼時候可以退選？\n\n也可以直接新增：\n・下週三晚上7點考微積分第三章\n・星期五要交國文作業\n\n記錯了也可以改：\n・微積分改成星期四考\n・國文作業不用交了\n\n停課、補課、換教室也可以記：\n・下週三國文停課\n・國文 1/9 早上10點到12點補課\n・星期四的Linux換到BGC0614\n・國文沒有要停課了\n\n也可以在指定的時間提醒你：\n・明天通識課前10分鐘提醒我做線上測驗\n・今天晚上8點提醒我交作業\n・30分鐘後提醒我\n\n打「提醒」可以看設好的提醒，打「行事曆」可以看學校行事曆，打「通知」可以看今天早上 6 點的通知，打「用量」可以看 AI 還剩多少。';

// ---------- 日期（都用台北時間的 YYYY-MM-DD 字串） ----------
export const today = (now = Date.now()) => new Date(now + 8 * 36e5).toISOString().slice(0, 10);
export const clockNow = (now = Date.now()) => new Date(now + 8 * 36e5).toISOString().slice(11, 16);
export const plus = (d, n) => new Date(Date.parse(d) + n * 864e5).toISOString().slice(0, 10);
const dow = d => new Date(d).getUTCDay();
const gap = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 864e5);
const md = d => `${+d.slice(5, 7)}/${+d.slice(8)}（${W[dow(d)]}）`;
export const realDate = d => /^\d{4}-\d\d-\d\d$/.test(d) && !isNaN(Date.parse(d)) && plus(d, 0) === d;

// ---------- 課表 ----------
const termOf = (data, d) => data.terms.find(t => t.start <= d && d <= t.end);
// 還沒結束的學期，目前（或最近要開始）的排第一
const termsLeft = (data, now) => data.terms.filter(t => t.end >= now && data.courses.some(c => c.term === t.name)).sort((a, b) => a.start < b.start ? -1 : 1);
// 某一天可能會用到的科目：那學期的優先，沒有才列出其他學期
function names(data, d) {
  const of = l => [...new Set(l.map(c => c.name))], own = of(data.courses.filter(c => c.term === termOf(data, d)?.name));
  own.sort((a, b) => a.includes('課輔') - b.includes('課輔')); // 說「Linux」時先想到正課，不是課輔
  return own.length ? own : of(data.courses.filter(c => termsLeft(data, d).some(t => t.name === c.term)));
}

function merged(data, term, weekday) {
  const out = [];
  for (const c of data.courses.filter(c => c.term === term && c.day === weekday).sort((a, b) => a.start - b.start)) {
    const p = out.at(-1);
    if (p && p.name === c.name && p.room === c.room && p.end + 1 === c.start && c.start !== 5) p.end = c.end;
    else out.push({ ...c });
  }
  return out;
}
const clock = (data, c) => { const at = n => data.periods.find(p => p.n === n); return at(c.start).start && at(c.end).end ? `${at(c.start).start}-${at(c.end).end}` : ''; };
// 停課、補課、換教室都是使用者用 LINE 記的，load() 會放進 data.changes；補課另外放進 data.extras。整天停課的科目寫「全部課程」
const CHANGE = ['停課', '補課', '換教室'];
const ALL = '全部課程';
const isOff = (data, d, name) => (data.changes || []).some(o => o.kind === '停課' && o.date === d && (o.course === name || o.course === ALL));
// 換教室：只有那天，或從那天起每週同一天。有好幾筆時，用日期最近的
const moved = (data, d, list) => list.map(c => {
  const r = (data.changes || []).filter(o => o.kind === '換教室' && o.course === c.name && o.date <= d && d <= o.until && dow(o.date) === dow(d)).sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : a.id - b.id).at(-1);
  return r ? { ...c, room: r.room + '（換教室）' } : c;
});
// 有給日期 d 才會標出停課
function classes(data, term, weekday, d) {
  const list = merged(data, term, weekday);
  return (d ? moved(data, d, list) : list).map(c => `${isOff(data, d, c.name) ? '【停課】' : ''}${clock(data, c) && clock(data, c) + ' '}${c.name}${c.room && ' ' + c.room}${c.teacher ? ` ${c.teacher}老師` : ''}（第${c.start === c.end ? c.start : c.start + '-' + c.end}節）`);
}

// 只上某一天的課，例如補課
const extras = (data, ok) => (data.extras || []).filter(x => ok(x.date)).sort((a, b) => a.date + a.start < b.date + b.start ? -1 : 1);
const extraText = (data, x) => `${isOff(data, x.date, x.name) ? '【停課】' : ''}${x.start}-${x.end} ${x.name}${x.room && ' ' + x.room}（只有這天）`;

function dayInfo(data, d) {
  const { note, list } = regular(data, d), more = moved(data, d, extras(data, x => x === d)).map(x => extraText(data, x));
  return more.length ? { note: '', list: [...(list.length ? list : [note]), ...more] } : { note, list };
}
function regular(data, d) {
  const holiday = data.holidays.find(h => h.date === d);
  if (holiday) return { note: `放假：${holiday.name}`, list: [] };
  const term = termOf(data, d);
  if (!term) return { note: '不在學期中，沒有課', list: [] };
  if (!data.courses.some(c => c.term === term.name)) return { note: '這學期的課表沒有輸入，不知道有什麼課', list: [] };
  const list = classes(data, term.name, dow(d) || 7, d);
  return { note: list.length ? '' : '沒有課', list };
}

// 某一天本來要上的課名，包含已經停課的
const onDay = (data, d) => [...new Set([
  ...(data.holidays.some(h => h.date === d) ? [] : merged(data, termOf(data, d)?.name, dow(d) || 7)), ...extras(data, x => x === d),
].map(c => c.name))];

export function dayText(data, items, d, label) {
  const { note, list } = dayInfo(data, d), due = (items || []).filter(q => q.date === d);
  const lines = [`${label ? label + ' ' : ''}${md(d)}`, ...(list.length ? list : [note])];
  for (const q of due) lines.push(`${q.hw ? '要交' : q.kind}：${q.course}${q.note ? '，' + q.note : ''}`);
  for (const e of data.exams) if (e.start <= d && d <= e.end) lines.push(`${e.name}進行中`);
  if (!items) lines.push('（現在讀不到小考、功課和停課補課）');
  return lines.join('\n');
}

export function dueText(data, items, now, ids) {
  const all = [
    ...(items || []).filter(q => q.hw || q.date >= now).map(q => ({ d: q.date, t: `${ids ? `[編號 ${q.id}] ` : ''}${q.course} ${q.kind}${q.note ? '，' + q.note : ''}` })),
    ...data.exams.filter(e => e.end >= now).map(e => ({ d: e.start, t: `${e.name}（到 ${md(e.end)}）` })),
  ].sort((a, b) => a.d < b.d ? -1 : 1);
  const lines = all.map(x => { const n = gap(now, x.d); return `${md(x.d)} ${x.t}，${n > 0 ? `還有 ${n} 天` : n ? '已經開始或過期' : '就是今天'}`; });
  if (!items) lines.push('（現在讀不到小考和功課）');
  return lines.join('\n') || '目前沒有考試或功課。';
}

// 學校行事曆：日程、大考、放假日
export function calendarText(data, now, max = 99) {
  const all = [...(data.events || []), ...data.exams, ...data.holidays.map(h => ({ name: h.name + '（放假）', start: h.date, end: h.date }))]
    .filter(e => e.end >= now).sort((a, b) => a.start < b.start ? -1 : 1);
  return all.slice(0, max).map(e => {
    const n = gap(now, e.start);
    return `${md(e.start)}${e.end > e.start ? `到 ${md(e.end)}` : ''} ${e.name}，${n > 0 ? `還有 ${n} 天` : e.end > e.start ? '進行中' : '就是今天'}`;
  }).join('\n');
}

const weekText = (data, term) => [1, 2, 3, 4, 5, 6, 7].map(n => [n, classes(data, term, n)]).filter(([, l]) => l.length)
  .map(([n, l]) => `星期${W[n % 7]}\n${l.join('\n')}`).join('\n\n');

// 「下週三」這種說法先算好，AI 查表就不會算錯
function dayName(now, d) {
  const n = gap(now, d), monday = plus(now, -((dow(now) || 7) - 1)), week = Math.floor(gap(monday, d) / 7);
  return [['今天', '明天', '後天'][n], ['這週', '下週', '下下週'][week] && ['這週', '下週', '下下週'][week] + W[dow(d)]].filter(Boolean).join('、');
}

// 停課、補課、換教室的內容，一項一行
const what = q => q.kind === '換教室' ? `${md(q.date)}${q.until > q.date ? `起每週${W[dow(q.date)]}` : ''}改到 ${q.room}${q.note && '，' + q.note}` : [md(q.date), q.time, q.room, q.note].filter(Boolean).join(' ');
const changeText = (data, now, ids) => (data.changes || []).filter(q => (q.until || q.date) >= now).sort((a, b) => a.date < b.date ? -1 : 1)
  .map(q => `${ids ? `[編號 ${q.id}] ` : ''}${q.kind}：${q.course} ${what(q)}`).join('\n');

const remindText = (data, ids) => (data.reminds || []).map(q => `${ids ? `[編號 ${q.id}] ` : ''}${md(q.date)} ${q.time} ${q.course}`).join('\n');

export function prompt(data, items, now, history = []) {
  const days = Array.from({ length: DAYS_AHEAD + 1 }, (_, i) => plus(now, i)).map(d => {
    const { note, list } = dayInfo(data, d);
    return `${d} ${dayName(now, d)}：${list.length ? list.join('；') : note}`;
  });
  return `你是大學生的課表小幫手。${STYLE}
只能根據下面的資料回答，資料沒有的就說不知道，不要自己編。

今天是 ${now} 星期${W[dow(now)]}，現在 ${data.clock}。

【接下來每一天的課】
${days.join('\n')}

${termsLeft(data, now).map(t => `【${t.name} 學期的整週課表，${t.start} 到 ${t.end}${t.start > now ? '，還沒開始' : '，就是現在這學期'}】\n${weekText(data, t.name)}`).join('\n\n')}

【考試、小考和功課】（有編號的是使用者自己記的，可以改）
${dueText(data, items, now, true)}

【已經記下的停課、補課、換教室】（有編號的可以改，「全部課程」是那天整天停課）
${changeText(data, now, true) || '（沒有）'}

【已經設好的提醒】（有編號的可以改，時間到了 LINE 會傳訊息）
${remindText(data, true) || '（沒有）'}

【學校行事曆】（不能用 change 修改，要改請他打開後台）
${calendarText(data, now) || '（沒有資料）'}

【可以用的科目】${termsLeft(data, now).map(t => `${t.name}：${names(data, t.start).join('、')}`).join('\n')}

【剛剛的對話】
${history.map(h => `使用者：${h.u}\n你：${h.a}`).join('\n') || '（沒有）'}

使用者的話可能是接著剛剛的對話說的，例如「要」「對」「改成七點」，要一起看才知道意思。
只輸出一個 JSON 物件，不要有其他文字。

一、只是問問題或聊天：{"do":"answer","reply":"你的回答"}
二、要記下、修改或移除小考、功課、停課、補課、換教室和提醒：{"do":"change","list":[...]}，一句話說了幾件事就放幾項，最多三項，每一項是：
- 新增：{"op":"add","kind":"類型","course":"科目","date":"YYYY-MM-DD","time":"時間","note":"範圍或內容"}
- 修改：{"op":"edit","id":編號,"kind":"","date":"","time":"","note":""}，只填有要改的，其他留空字串。只能改同一科，不能換科目
- 移除：{"op":"delete","id":編號}

規則：
- kind 只能是「小考」「期中考」「期末考」「功課」「停課」「補課」「換教室」「提醒」。沒說是哪種考試就寫小考；作業和報告都是功課。考試不能改成功課，要移除再新增。
- 某一天的某一科不用上課（停課、老師請假、不用去上課），kind 寫「停課」，用 add，就算那天那科已經有考試或功課也一樣。例如「下禮拜三的國文會停課一次」：
  {"do":"change","list":[{"op":"add","kind":"停課","course":"國文(一)","date":"查表找到的下週三","time":"","note":""}]}
- 整天都停課（例如颱風），course 寫「全部課程」。停課的 note 只寫原因，沒說就空字串。
- 說停課取消了、還是要上課，就用 delete 移除那個停課的編號。停課改到別天，用 edit 改 date。
- 補課（多上一次課）：{"op":"add","kind":"補課","course":"科目","date":"YYYY-MM-DD","time":"15:20-17:10","room":"教室","note":""}。time 要有開始和結束；使用者說第幾節就寫 "第3-4節"；只說開始、沒說幾點結束，就用 answer 問。沒說教室就空字串。
- 換教室：{"op":"add","kind":"換教室","course":"科目","date":"YYYY-MM-DD","room":"新教室","weekly":false,"note":""}。只換一次 weekly 是 false；說「以後都」「每週」才是 true，那時 date 寫下一次上課的日期。一科每週上兩天、兩天都要換，就放兩項。線上上課的 room 寫「線上」。
- 某天的課改到別的時間上，要放兩項：原本那天「停課」，新的時間「補課」。
- 修改補課和換教室用 edit，只填有要改的 date、time、room。取消就用 delete。
- 使用者要你在某個時間提醒他（有說幾點、上課前幾分鐘、或多久以後），kind 寫「提醒」，不要記成功課：{"op":"add","kind":"提醒","text":"要做的事","date":"YYYY-MM-DD","time":"","course":"","before":0,"after":0}。時間只用下面一種寫法，不要自己加減：
  說幾點就寫 time，例如晚上八點是 "20:00"；說某一科上課前幾分鐘，就寫 course 和 before（分鐘）；說多久以後，就只寫 after（分鐘）。
  例如「明天通識課前10分鐘提醒我做線上測驗」：{"do":"change","list":[{"op":"add","kind":"提醒","text":"做通識的線上測驗","date":"明天的日期","time":"","course":"通識教育講座","before":10,"after":0}]}
- 要提醒但完全沒說時間，用 answer 問幾點。提醒只能一次一次設，不能每天或每週自動重複，使用者要重複時用 answer 告訴他。改提醒用 edit，取消用 delete。
- 只是問有沒有停課、補課、換教室，用 answer 看上面的表回答；標【停課】的課那天不用上。
- 同一科、同一天已經有編號時，是要修改那一項，不要重複新增。不同科目一定是另一項，要用 add。
- 一句話提到兩科，list 就要有兩項，不可以漏掉。例如編號 7 是國文小考，使用者說「國文改成上課時間考，同一天晚上八點還有英文考試」：
  {"do":"change","list":[{"op":"edit","id":7,"kind":"","date":"","time":"class","note":""},{"op":"add","kind":"小考","course":"英文(一)","date":"那一天","time":"20:00","note":""}]}
- time 寫 24 小時制，例如晚上七點是 "19:00"；說在上課時間考就寫 "class"；沒說就空字串。時間不要寫進 note。
- note 只寫那一項自己的範圍或內容，不要把別科的事寫進去；沒有就空字串。
- 日期要查上面的表，不要自己算。同一句話前面說了日期，後面沒說，就是同一天。
- 缺少科目或日期，又不能從對話看出來，就用 answer 問清楚。
- 你只是提出要改什麼，程式會請使用者按按鈕確認，所以不要說已經改好了。除了停課、補課、換教室，課表本身不能改（例如加一門新的課、換老師），請他打開後台。`;
}

// ---------- 讀資料 ----------
async function get(url, key) {
  const r = await fetch(url, { headers: { 'User-Agent': 'csie-timetable', ...(key && { Authorization: 'Bearer ' + key }) } });
  if (!r.ok) throw Error(`${new URL(url).host} ${r.status}`);
  return r.json();
}
const owner = env => env.REPO.split('/')[0].toLowerCase();
const site = env => `https://${owner(env)}.github.io/${env.REPO.split('/')[1]}/`;

const SPAN = /^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/;
const EXAM = ['小考', '期中考', '期末考'];
export function parseIssue(env, x) {
  if (x.pull_request || x.user?.login?.toLowerCase() !== owner(env)) return null; // 別人開的不算
  const f = Object.fromEntries([...(x.body || '').matchAll(/^(科目|類型|日期|範圍|繳交|內容|停課|補課|換教室|直到|時間|教室|備註)[：:][ \t]*(.*?)\s*$/gm)].map(m => [m[1], m[2]]));
  const change = CHANGE.find(k => f[k]);
  if (change) {
    const d = f[change], q = { id: x.number, kind: change, course: f['科目'], date: d, note: f['備註'] || '', hw: false, change: true };
    if (!q.course || !realDate(d)) return null;
    if (change === '補課') return SPAN.test(f['時間']) ? { ...q, time: f['時間'], room: f['教室'] || '' } : null;
    if (change === '換教室') return f['教室'] ? { ...q, room: f['教室'], until: realDate(f['直到'] || '') ? f['直到'] : d } : null;
    return q;
  }
  const hw = !!f['繳交'], date = f['繳交'] || f['日期'] || '';
  return f['科目'] && realDate(date) ? { id: x.number, course: f['科目'], date, note: f[hw ? '內容' : '範圍'] || '', hw, kind: hw ? '功課' : EXAM.includes(f['類型']) ? f['類型'] : '小考' } : null;
}
// 把停課、補課、換教室從小考和功課裡分出來
export function arrange(data, items) {
  const changes = (items || []).filter(q => q.change);
  const more = changes.filter(q => q.kind === '補課').map(q => ({ name: q.course + '補課', room: q.room, date: q.date, start: q.time.slice(0, 5), end: q.time.slice(6) }));
  return { data: { ...data, changes, extras: [...(data.extras || []), ...more] }, items: items && items.filter(q => !q.change) };
}
async function load(env) {
  const [data, items] = await Promise.all([
    get(site(env) + 'data.json'),
    // 讀不到時回傳 null，才不會誤報「沒有功課」
    get(`https://api.github.com/repos/${env.REPO}/issues?state=open&per_page=100`, env.GITHUB_KEY)
      .then(l => l.map(x => parseIssue(env, x)).filter(Boolean)).catch(e => (console.error('issues', e.message), null)),
  ]);
  return arrange(data, items);
}

// ---------- 每天早上 6 點的通知 ----------
// 內容要和 notify.py 的 build_message() 一樣，改了這裡，那邊也要改
const COUNTDOWN = 14; // 大考幾天前開始倒數
const short = d => `${+d.slice(5, 7)}/${+d.slice(8)}`;
function schoolLines(data, d) {
  const now = [], later = [];
  for (const e of [...(data.events || [])].sort((a, b) => a.start + a.end < b.start + b.end ? -1 : 1)) {
    const start = gap(d, e.start), end = gap(d, e.end);
    if (start > 0) {
      if (!later.length || later[0].start === e.start) later.push({ start: e.start, t: `・${short(e.start)} ${e.name}（${start === 1 ? '明天' : `還有 ${start} 天`}）` });
    } else if (end >= 0) now.push(`・${e.name}（${e.start === e.end ? '今天' : end < 2 ? ['今天', '明天'][end] + '最後一天' : `${start === 0 ? '今天開始，' : ''}到 ${short(e.end)}，還有 ${end} 天`}）`);
  }
  return [...now, ...later.map(x => x.t)];
}
// 沒有值得講的就回傳 null
export function notice(data, items, d) {
  const holiday = data.holidays.find(h => h.date === d), at = n => data.periods.find(p => p.n === n);
  let slots = holiday ? [] : moved(data, d, merged(data, termOf(data, d)?.name, dow(d) || 7)).map(c => {
    const a = at(c.start).start, b = at(c.end).end;
    return { a, b, t: a && b ? `${a}-${b}` : `第 ${c.start === c.end ? c.start : `${c.start}-${c.end}`} 節`, name: c.name, info: [c.room, c.teacher && c.teacher + '老師'] };
  });
  for (const x of moved(data, d, data.extras || [])) if (x.date === d) slots.push({ a: x.start, b: x.end, t: `${x.start}-${x.end}`, name: x.name, info: [x.room, '只有今天'] });
  const off = [...new Set(slots.map(s => s.name).filter(n => isOff(data, d, n)))];
  slots = slots.filter(s => !off.includes(s.name));
  if (slots.every(s => s.a)) slots.sort((x, y) => x.a < y.a ? -1 : x.a > y.a ? 1 : 0);
  const lines = slots.flatMap(s => [`${s.t} ${s.name}`, ...(s.info.some(Boolean) ? ['　' + s.info.filter(Boolean).join(' ')] : [])]);
  if (off.length) lines.push(`停課：${off.join('、')}`);

  const alerts = [];
  let worth = lines.length > 0;
  for (const [label, when] of [['今天', d], ['明天', plus(d, 1)]]) for (const q of items || []) if (q.date === when) {
    const note = !q.hw && q.note.endsWith(q.kind) ? q.note.slice(0, -q.kind.length).trim() : q.note.trim(); // 前面已經寫了期末考，不重複
    alerts.push(`${label}${q.hw ? '要交' : q.kind}：${q.course}${note && `（${note}）`}`);
    worth = true;
  }
  if (!items) alerts.push('（現在讀不到小考、功課和停課補課，請打開課表看）');
  for (const e of [...data.exams].sort((a, b) => a.start < b.start ? -1 : 1)) {
    const left = gap(d, e.start);
    if (left <= 0 && d <= e.end) { alerts.push(`${e.name}進行中，到 ${e.end.slice(5).replace('-', '/')}`); worth = true; }
    else if (left > 0 && left <= COUNTDOWN) { alerts.push(`${e.name}還有 ${left} 天`); worth ||= [1, 3, 7, 14].includes(left); }
  }
  const school = schoolLines(data, d);
  if (!worth && !school.length) return null;

  // 最重要的放前面：手機跳出通知時只看得到開頭幾行
  const last = slots.reduce((m, s) => s.b > m ? s.b : m, '');
  const title = `${md(d)}：` + (slots.length ? `${slots.length} 門課${slots.every(s => s.a && s.b) ? `，${slots[0].a} 到 ${last}` : ''}` : holiday ? `放假，${holiday.name}` : '今天沒有課');
  const parts = [['考試和功課', alerts], ['今天的課', lines], ['學校行事曆', school]].filter(([, l]) => l.length).map(([n, l]) => `【${n}】\n${l.join('\n')}`);
  return `${title}\n\n${[...parts, '看清單或新增考試、功課：'].join('\n\n')}`;
}
// 同一天的編號都一樣，LINE 收到第二次會回 409，不會再傳一次。算法和 notify.py 的 uuid5 相同
export async function dayKey(repo, d) {
  const space = Uint8Array.from('6ba7b8119dad11d180b400c04fd430c8'.match(/../g), h => parseInt(h, 16));
  const b = new Uint8Array(await crypto.subtle.digest('SHA-1', new Uint8Array([...space, ...new TextEncoder().encode(`${repo}/${d}`)]))).slice(0, 16);
  b[6] = b[6] & 15 | 80; b[8] = b[8] & 63 | 128;
  return [...b].map(x => x.toString(16).padStart(2, '0')).join('').replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-');
}
// 專案 60 天沒更新，GitHub 會停掉備用通知和新增後的確認，所以提前提醒
async function expiry(env, d) {
  const idle = await get(`https://api.github.com/repos/${env.REPO}`, env.GITHUB_KEY).then(r => gap(today(Date.parse(r.pushed_at)), d)).catch(() => 0);
  return idle < 50 ? '' : `\n\n備用通知和新增後的確認，約 ${Math.max(0, 60 - idle)} 天後會停止。打開課表的「後台」，按「延長備用通知」就好。`;
}
const SENT = '0-sent'; // 記住最後一次是哪一天傳的，GitHub 的備用通知會來查
export async function morning(env, d = today(), wait = 15000) {
  if (await env.USAGE?.get(SENT) === d) return '今天傳過了';
  for (let i = 0; ; i++) try {
    const { data, items } = await load(env);
    if (!items && i < 2) throw Error('讀不到小考和功課');
    const text = notice(data, items, d);
    if (!text) return '今天沒有要通知的';
    const r = await fetch(LINE + '/v2/bot/message/broadcast', {
      method: 'POST', headers: { Authorization: 'Bearer ' + await lineToken(env), 'Content-Type': 'application/json', 'X-Line-Retry-Key': await dayKey(env.REPO, d) },
      body: JSON.stringify({ messages: [say(`${text}\n${site(env)}#exam${await expiry(env, d)}`)] }),
    });
    if (!r.ok && r.status !== 409) throw Error(`LINE ${r.status} ${await r.text()}`);
    await env.USAGE?.put(SENT, d).catch(e => console.error('sent', e.message));
    return '通知已傳到 LINE';
  } catch (e) {
    console.error('morning', e.message);
    if (i >= 3) throw e;
    await new Promise(ok => setTimeout(ok, wait));
  }
}

// ---------- AI ----------
export function readJson(out) {
  let t = out?.choices?.[0]?.message?.content ?? out?.response ?? '';
  if (typeof t === 'object') return t;
  t = t.replace(/<think>[\s\S]*?<\/think>/g, '');
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a < 0 || b < a) throw Error('AI 沒有回傳 JSON');
  return JSON.parse(t.slice(a, b + 1));
}
// 每問一次就記一筆，8 天後自動刪除。日期用 UTC，剛好和 Cloudflare 重新計算的時間一樣
async function count(env, [read, write], u) {
  if (!env.USAGE || !u) return;
  const n = (u.prompt_tokens * read + u.completion_tokens * write) / 1e6;
  await env.USAGE.put(`${new Date().toISOString()} ${crypto.randomUUID()}`, '', { metadata: { n }, expirationTtl: 8 * 86400 })
    .catch(e => console.error('usage', e.message));
}
async function usage(env, token) {
  const rows = [], day = new Date().toISOString().slice(0, 10), num = n => Math.round(n).toLocaleString('en-US');
  for (let cursor, end = false; !end;) {
    const r = await env.USAGE.list({ cursor });
    rows.push(...r.keys.filter(k => k.name.slice(0, 10) > plus(day, -7)).map(k => ({ d: k.name.slice(0, 10), n: k.metadata?.n || 0 })));
    end = r.list_complete; cursor = r.cursor;
  }
  const sum = l => l.reduce((a, x) => a + x.n, 0), now = rows.filter(x => x.d === day), left = Math.max(0, FREE - sum(now));
  const each = rows.length ? sum(rows) / rows.length : 14; // 平均問一次幾點
  const lines = ['AI 用量（估計）', `今天用了 ${num(sum(now))} 點，問了 ${now.length} 次`, `還剩 ${num(left)} 點，大約可以再問 ${num(Math.floor(left / each))} 次`,
    `最近 7 天：${num(sum(rows))} 點，${rows.length} 次`, '每天早上 8 點重新計算，用完只會暫停，不會扣錢。'];
  try {
    const h = { headers: { Authorization: 'Bearer ' + token } }, [q, c] = await Promise.all(['', '/consumption'].map(p => fetch(LINE + '/v2/bot/message/quota' + p, h).then(r => r.json())));
    if (q.value && c.totalUsage >= 0) lines.push('', 'LINE 通知', `這個月傳了 ${c.totalUsage}／${q.value} 則（你問我答的不算）`);
  } catch (e) { console.error('quota', e.message); }
  return lines.join('\n');
}

const late = (p, s) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(Error('太久了')), s * 1000))]);
async function ask(env, system, text) {
  let last, think = THINK;
  for (const [model, rate] of Object.entries(MODELS)) try {
    const out = await late(env.AI.run(model, {
      messages: [{ role: 'system', content: system }, { role: 'user', content: text }],
      max_completion_tokens: think ? 3000 : 1000, temperature: 0.2, chat_template_kwargs: { enable_thinking: think },
    }), think ? 17 : 9); // Cloudflare 最多讓我們跑 30 秒
    await count(env, rate, out?.usage);
    const r = readJson(out);
    if ((r.do === 'change' && Array.isArray(r.list) && r.list.length) || (r.do === 'answer' && typeof r.reply === 'string' && r.reply.trim())) return r;
    throw Error('AI 的格式不對');
  } catch (e) { last = e; think = false; console.error(model, e.message); }
  throw last;
}

// ---------- 回覆 ----------
const say = text => ({ type: 'text', text: text.slice(0, 4900) });

// 時間寫在範圍的最前面，例如「19:00 第三章」，網頁和每天的通知就會一起顯示
const TIME = /^(\d\d:\d\d(?:-\d\d:\d\d)?) ?/;
function classTime(data, d, course) {
  const c = merged(data, termOf(data, d)?.name, dow(d) || 7).find(c => c.name === course);
  return c ? clock(data, c) : '';
}

// 只說「微積分」，或 AI 挑到別學期的「微積分(二)」，都換成清單裡的
function pickCourse(courses, wanted) {
  const base = wanted.replace(/[(（].*/, '');
  return courses.find(c => c === wanted) || courses.find(c => base && (c.startsWith(base) || base.startsWith(c.replace(/\(.*/, ''))));
}
const text = v => String(v ?? '').replace(/\s+/g, ' ').trim();

// 停課要對照那一天真的有的課
function checkOff(data, old, x, now) {
  const date = text(x.date) || old?.date || '', wanted = text(x.course) || old?.course || '';
  if (!realDate(date) || date < now || gap(now, date) > 365) return `${wanted}是哪一天停課？請連日期一起再說一次，例如「下週三國文停課」。`;
  const day = onDay(data, date);
  if (!day.length) return `${md(date)}本來就沒有課，不用記停課。`;
  if (!wanted) return `${md(date)}是哪一科停課？\n${day.join('、')}\n整天都停課的話，請說「全部停課」。`;
  const course = /^(全部|整天|所有)/.test(wanted) ? ALL : pickCourse(day, wanted);
  if (!course) return `${md(date)}沒有${wanted}的課，那天有：\n${day.join('、')}`;
  if ((data.changes || []).some(o => o.kind === '停課' && o.id !== old?.id && o.date === date && (o.course === course || o.course === ALL))) return `${md(date)}的${course}已經記過停課了。`;
  return { op: old ? 'edit' : 'add', id: old?.id, kind: '停課', hw: false, course, date, note: (text(x.note) || old?.note || '').slice(0, 60) };
}
// 「第3-4節」或「9:00-10:30」都整理成 09:00-10:30；看不懂就回傳空字串
function span(data, v) {
  const t = text(v).replace(/\s/g, '').replace(/[~～–—到至]/g, '-'), n = /^第?(\d+)(?:-第?(\d+))?節?$/.exec(t);
  const at = i => data.periods.find(p => p.n === +i);
  const s = n ? `${at(n[1])?.start}-${at(n[2] || n[1])?.end}` : t.replace(/(^|-)(\d):/g, '$10$2:');
  return SPAN.test(s) && s.slice(0, 5) < s.slice(6) ? s : '';
}
const roomText = v => text(v).replace(/[a-z]+/g, s => s.toUpperCase()).slice(0, 20);
function checkExtra(data, old, x, now) {
  const date = text(x.date) || old?.date || '', wanted = text(x.course) || old?.course || '';
  // 放假時補課也可以，所以目前學期和那一天所屬學期的科目都算
  const lists = [names(data, realDate(date) ? date : now), names(data, now)], all = [...new Set([...(termOf(data, date) ? lists : lists.reverse()).flat(), ...(data.extras || []).map(e => e.name).filter(n => !n.endsWith('補課'))])];
  const course = pickCourse(all, wanted);
  if (!course) return `是哪一科要補課？\n${all.join('、')}`;
  if (!realDate(date) || date < now || gap(now, date) > 365) return `${course}是哪一天補課？請連日期和時間一起再說一次，例如「1/9 早上10點到12點補${course}」。`;
  const time = text(x.time) ? span(data, x.time) : old?.time;
  if (!time) return `${course} ${md(date)}補課是幾點到幾點？也可以說第幾節到第幾節。`;
  return { op: old ? 'edit' : 'add', id: old?.id, kind: '補課', hw: false, course, date, time, room: roomText(x.room) || old?.room || '', note: (text(x.note) || old?.note || '').slice(0, 60) };
}
function checkRoom(data, old, x, now) {
  const date = text(x.date) || old?.date || '', wanted = text(x.course) || old?.course || '', room = roomText(x.room) || old?.room || '';
  // 已經開始的「每週換教室」可以改教室，日期不用重填
  if (!realDate(date) || (date < now && date !== old?.date) || gap(now, date) > 365) return `${wanted}是哪一天換教室？請連日期一起再說一次，例如「下週三國文換到BGC0614」。`;
  const day = onDay(data, date), course = pickCourse(day, wanted);
  if (!course) return day.length ? `${md(date)}${wanted ? `沒有${wanted}的課` : '是哪一科換教室？'}，那天有：\n${day.join('、')}` : `${md(date)}本來就沒有課，不用記換教室。`;
  if (!room) return `${md(date)}的${course}換到哪一間教室？`;
  const weekly = typeof x.weekly === 'boolean' && (!old || text(x.date) || x.weekly) ? x.weekly : !!old && old.until > old.date;
  const until = weekly ? termOf(data, date)?.end || date : date;
  // 同一天已經記過，就改那一筆
  old ||= (data.changes || []).find(o => o.kind === '換教室' && o.course === course && o.date === date);
  return { op: old ? 'edit' : 'add', id: old?.id, kind: '換教室', hw: false, course, date, until, room, note: (text(x.note) || old?.note || '').slice(0, 60) };
}

// 在指定的時間提醒。要提醒的事放在 course，時間由程式算，不讓 AI 加減
function checkRemind(data, old, x, now) {
  const what = (text(x.text) || old?.course || text(x.note) || (text(x.course) && `${text(x.course)}要上課了`) || '時間到了').slice(0, 40);
  const after = +x.after || 0, before = +x.before || 0;
  let date = text(x.date) || old?.date || now, time = text(x.time).replace(/^(\d):/, '0$1:');
  if (after > 0) {
    const t = new Date(Date.parse(`${now}T${data.clock}:00Z`) + Math.round(after) * 6e4).toISOString();
    date = t.slice(0, 10); time = t.slice(11, 16);
  } else if (!time && text(x.course)) {
    if (!realDate(date)) return `「${what}」是哪一天要提醒？`;
    const day = onDay(data, date), course = pickCourse(day, text(x.course));
    if (!course) return `${md(date)}沒有${text(x.course)}的課，請直接說幾點要提醒。`;
    const start = [...(data.holidays.some(h => h.date === date) ? [] : merged(data, termOf(data, date)?.name, dow(date) || 7)).map(c => ({ name: c.name, a: data.periods.find(p => p.n === c.start).start })), ...extras(data, d => d === date).map(e => ({ name: e.name, a: e.start }))]
      .filter(c => c.name === course && c.a).map(c => c.a).sort()[0];
    if (!start) return `不知道${course}幾點上課，請直接說幾點要提醒。`;
    const t = new Date(Date.parse(`${date}T${start}:00Z`) - Math.round(before) * 6e4).toISOString();
    date = t.slice(0, 10); time = t.slice(11, 16);
  }
  time ||= old?.time || '';
  if (!realDate(date) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return `「${what}」要在哪一天、幾點提醒？例如「明天下午3點10分提醒我${what}」。`;
  if (`${date} ${time}` <= `${now} ${data.clock}`) return `${md(date)} ${time} 已經過了，請換一個時間。`;
  if (gap(now, date) > 365) return '太久以後了，最多只能設一年內的提醒。';
  return { op: old ? 'edit' : 'add', id: old?.id, kind: '提醒', hw: false, course: what, date, time, note: '' };
}

// 把 AI 說的一項檢查一遍，整理成 { op, id, kind, hw, course, date, note }，補課和換教室還有 room、time、until；有問題就回傳要問使用者的話
function check(data, items, x, now) {
  const old = x.op === 'add' ? null : (items || []).find(q => q.id === +x.id);
  if (x.op !== 'add' && !old) return '找不到你要改的那一項，請說清楚是哪一科、哪一天的。';
  if (x.op === 'delete') return { ...old, op: 'delete' };
  const special = [...CHANGE, '提醒'], change = special.find(k => k === (text(x.kind) || old?.kind));
  // 停課、補課、換教室和考試是不同的事，不能互相改，變成新增一項
  if (old && change !== special.find(k => k === old.kind)) return check(data, items, { ...x, op: 'add', course: text(x.course) || old.course, date: text(x.date) || old.date }, now);
  if (change) return { 停課: checkOff, 補課: checkExtra, 換教室: checkRoom, 提醒: checkRemind }[change](data, old, x, now);
  const hw = old ? old.hw : text(x.kind) === '功課';
  const kind = hw ? '功課' : EXAM.includes(text(x.kind)) ? text(x.kind) : old?.kind || '小考';
  const date = text(x.date) || old?.date || '', wanted = text(x.course) || old?.course || '';
  const courses = names(data, realDate(date) && date >= now ? date : now);
  const course = pickCourse(courses, wanted);
  if (!course) return `是哪一科的${kind}？\n${courses.join('、')}`;
  if (!realDate(date) || date < now || gap(now, date) > 365) return `${course}的${kind}是哪一天？請連日期一起再說一次，例如「1/6 考${course}」。`;
  // 科目不同就是另一項：改成新增，原本那項留著，不然會被蓋掉
  if (old && text(x.course) && course !== old.course) return check(data, items, { ...x, op: 'add', kind: text(x.kind) || old.kind, date }, now);
  let time = text(x.time).replace(/(^|-)(\d):/g, '$10$2:');
  if (time === 'class') {
    time = classTime(data, date, course);
    if (!time) return `${md(date)}沒有${course}的課，請直接說幾點。`;
  } else if (!/^([01]\d|2[0-3]):[0-5]\d(-([01]\d|2[0-3]):[0-5]\d)?$/.test(time)) time = old?.note.match(TIME)?.[1] || '';
  const note = (text(x.note) || old?.note || '').replace(TIME, '').slice(0, 60);
  return { op: x.op === 'edit' ? 'edit' : 'add', id: old?.id, kind, hw, course, date, note: `${time} ${note}`.trim() };
}

const OP = { add: '新增', edit: '改成', delete: '移除' };
const show = q => `${OP[q.op]}${q.kind}：${q.course}\n${what(q)}`;
const SAME = ['kind', 'course', 'date', 'note', 'room', 'time', 'until'];
function confirm(data, items, list, now) {
  const all = [];
  items = [...(items || []), ...(data.changes || []), ...(data.reminds || [])];
  for (const x of list.slice(0, 3)) {
    const q = check(data, items, x, now);
    if (typeof q === 'string') return say(q);
    const old = items.find(i => i.id === q.id);
    if (q.op === 'edit' && SAME.every(k => old[k] === q[k])) continue; // 沒有不一樣
    all.push(q);
  }
  if (!all.length) return say('這一項本來就是這樣記的，不用改。');
  const pack = () => JSON.stringify(all.map(q => q.op === 'delete' ? ['delete', q.id] : [q.op, q.id || 0, q.kind, q.course, q.date, q.note, ...(q.kind === '提醒' ? ['', q.time] : q.kind === '補課' ? [q.room, q.time] : q.kind === '換教室' ? [q.room, q.until] : [])]));
  const body = () => `這樣對嗎？\n\n${all.map(show).join('\n\n')}`;
  // LINE 規定按鈕資料最多 300 字、內容最多 240 字，太長就縮短最長的備註
  while (pack().length > 300 || body().length > 240) { const q = all.reduce((a, b) => b.note.length > a.note.length ? b : a); if (!q.note) break; q.note = q.note.slice(0, -1); }
  return {
    type: 'template', altText: '請確認要改的內容',
    template: { type: 'confirm', text: body(), actions: [
      { type: 'postback', label: '確定', displayText: '確定', data: pack() },
      { type: 'postback', label: '不要', displayText: '不要', data: 'no' },
    ] },
  };
}

async function save(env, raw) {
  if (raw === 'no') return say('好，沒有更動。');
  const list = JSON.parse(raw);
  if (!Array.isArray(list[0])) return say('這是舊的按鈕，請再跟我說一次要記什麼。');
  const isRemind = ([, id, k]) => id >= FIRST || k === '提醒', onlyRemind = list.every(isRemind);
  if (!onlyRemind && !env.GITHUB_KEY) return say(`還沒設定 GitHub 鑰匙，請到這裡新增：\n${site(env)}#quiz`);
  const api = `https://api.github.com/repos/${env.REPO}/issues`, open = onlyRemind ? [] : await get(api + '?state=open&per_page=100', env.GITHUB_KEY), done = [];
  const send = async (url, method, body) => {
    const r = await fetch(url, { method, headers: { 'User-Agent': 'csie-timetable', Authorization: 'Bearer ' + env.GITHUB_KEY, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!r.ok) throw Error('GitHub ' + r.status);
  };
  try {
    for (const [op, id, k, c, d, n, room, more] of list) {
      if (isRemind([op, id, k])) {
        const r = await remind(env, { op, id, course: c, date: d, time: more });
        done.push(r.error || show({ ...r.q, op }).replace(OP[op], { add: '已新增', edit: '已改成', delete: '已移除' }[op]));
        continue;
      }
      const kind = k === 1 ? '功課' : k || '小考', hw = kind === '功課', old = op === 'add' ? null : open.filter(x => x.number === id).map(x => parseIssue(env, x))[0];
      if (op !== 'add' && !old) { done.push('有一項已經不在了，沒有更動。'); continue; }
      if (op === 'delete') { await send(`${api}/${id}`, 'PATCH', { state: 'closed' }); done.push(show({ ...old, op }).replace('移除', '已移除')); continue; }
      const title = `${kind}：${c} ${d}`, body = CHANGE.includes(kind) ? `科目：${c}\n${kind}：${d}\n${kind === '補課' ? `時間：${more}\n教室：${room}\n` : kind === '換教室' ? `直到：${more}\n教室：${room}\n` : ''}備註：${n}` : hw ? `科目：${c}\n繳交：${d}\n內容：${n}` : `科目：${c}\n${kind === '小考' ? '' : `類型：${kind}\n`}日期：${d}\n範圍：${n}`, q = { op, kind, course: c, date: d, note: n, room, ...(kind === '補課' ? { time: more } : { until: more }) };
      // 連按兩次「確定」也只會有一筆
      if (op === 'add' && open.some(x => x.title === title && (x.body || '').replace(/\r/g, '').trim() === body.trim())) { done.push(`${c}這一項已經有了。`); continue; }
      await send(op === 'add' ? api : `${api}/${id}`, op === 'add' ? 'POST' : 'PATCH', { title, body });
      done.push(show(q).replace(OP[op], op === 'add' ? '已新增' : '已改成'));
    }
  } catch (e) {
    console.error('save', e.message);
    return say([...done, '後面的沒有存成功，請等一下再說一次。'].join('\n\n'));
  }
  return say(done.join('\n\n'));
}

export async function answer(env, e, now = today(), token = '', history = [], clock = clockNow()) {
  if (e.type === 'postback') return save(env, e.postback.data);
  if (e.message.type !== 'text') return say('我只看得懂文字。\n\n' + HELP);
  const text = e.message.text.trim().slice(0, 500);
  if (env.USAGE && text.length <= 20 && /用量|額度/.test(text)) return say(await usage(env, token));
  const [{ data, items }, reminds] = await Promise.all([load(env), remind(env).catch(e => (console.error('remind', e.message), []))]);
  data.clock = clock; data.reminds = reminds;
  // 常用的問法不經過 AI，又快又不會錯
  const word = text.replace(/[\s?？!！。]/g, '').replace(/(有)?(什麼|哪些)課$|的課$|課表$/, '') || '課表';
  const near = { 今天: 0, 今日: 0, 明天: 1, 後天: 2 }[word];
  if (near !== undefined) return say(dayText(data, items, plus(now, near), word));
  if (/^(課表|整週|這週|本週)$/.test(word)) {
    const t = termsLeft(data, now)[0], other = changeText({ changes: data.changes.filter(q => q.kind !== '補課') }, now); // 補課已經列在單次的課裡
    return say(t ? `${t.name} 課表${t.start > now ? `（${md(t.start)} 開始）` : ''}\n\n${weekText(data, t.name)}${extras(data, d => d >= now).map(x => `\n\n${md(x.date)}\n${extraText(data, x)}`).join('')}${other && `\n\n停課、換教室\n${other}`}` : '還沒有輸入課表。');
  }
  if (/^(小考|功課|作業|考試|期中考|期末考)$/.test(word)) return say(dueText(data, items, now));
  if (/^(學校)?(行事曆|日程)$/.test(word)) return say(`學校行事曆\n\n${calendarText(data, now, 12) || '目前沒有資料。'}\n\n完整的在這裡：\n${site(env)}#calendar`);
  if (word === '提醒') return say(reminds.length ? `設好的提醒\n\n${remindText(data)}\n\n要取消或改時間，直接跟我說就好。` : '目前沒有設提醒。\n你可以說「明天通識課前10分鐘提醒我做線上測驗」。');
  if (word === '通知') return say(notice(data, items, now) || '今天沒有要通知的。');
  if (/^(說明|幫助|help|你好|嗨|hi)$/i.test(word)) return say(HELP);
  let r;
  try { r = await ask(env, prompt(data, items, now, history), text); }
  catch { return say(`AI 現在沒辦法回答，可能是今天的免費額度用完了，早上 8 點會恢復。\n打「今天」「明天」「課表」「考試」還是可以查。`); }
  return r.do === 'answer' ? say(r.reply.trim()) : confirm(data, items, r.list, now);
}

// ---------- 記得剛剛的對話 ----------
// Durable Object：Cloudflare 上的一個小記事本，存最近幾次對話，還有設好的提醒。
// 它可以設鬧鐘（setAlarm），時間到了 Cloudflare 會執行 alarm()
const FIRST = 100001; // 提醒的編號從這裡開始，才不會和 GitHub 的編號重複
export class Chat {
  constructor(ctx, env) { this.box = ctx.storage; this.env = env; }
  async reminds() { return (await this.box.get('reminds')) || []; }
  // 存起來，再把鬧鐘設成最早的那一個
  async keep(list, retry = Infinity) {
    list.sort((a, b) => a.at - b.at);
    await this.box.put('reminds', list);
    if (list.length) await this.box.setAlarm(Math.min(retry, ...list.filter(q => retry === Infinity || q.at > Date.now()).map(q => q.at)));
    else await this.box.deleteAlarm();
  }
  async remind(req) {
    const list = await this.reminds();
    if (req.method !== 'POST') return list;
    const { op, id, course, date, time } = await req.json(), old = list.find(q => q.id === id);
    if (op !== 'add' && !old) return { error: '這個提醒已經傳過或移除了，沒有更動。' };
    if (op === 'delete') { await this.keep(list.filter(q => q !== old)); return { q: old }; }
    const at = Date.parse(`${date}T${time}:00+08:00`);
    if (!(at > Date.now())) return { error: `${md(date)} ${time} 已經過了，沒有設提醒。` };
    if (list.some(q => q !== old && q.at === at && q.course === course)) return { error: `「${course}」這個提醒已經有了。` };
    if (op === 'add' && list.length >= 50) return { error: '提醒太多了，請先移除一些。' };
    const next = (await this.box.get('next')) || FIRST, q = { id: old?.id || next, kind: '提醒', course, date, time, note: '', at, key: crypto.randomUUID() };
    if (!old) await this.box.put('next', next + 1);
    await this.keep([...list.filter(o => o !== old), q]);
    return { q };
  }
  // 時間到了：傳到 LINE。失敗就每分鐘再試一次，半小時後放棄
  async alarm() {
    let failed = false;
    for (const q of (await this.reminds()).filter(q => q.at <= Date.now() + 1000)) {
      let ok = false;
      try {
        const r = await fetch(LINE + '/v2/bot/message/push', {
          method: 'POST', headers: { Authorization: 'Bearer ' + await lineToken(this.env), 'Content-Type': 'application/json', 'X-Line-Retry-Key': q.key },
          body: JSON.stringify({ to: this.env.OWNER_ID, messages: [say(`提醒：${q.course}\n（${q.time}）`)] }),
        });
        ok = r.ok || r.status === 409; // 409 是已經傳過了
        if (!ok) throw Error(`LINE ${r.status} ${await r.text()}`);
      } catch (e) { console.error('alarm', e.message); }
      if (ok || Date.now() - q.at > 30 * 6e4) await this.box.put('reminds', (await this.reminds()).filter(o => o.key !== q.key));
      else failed = true;
    }
    await this.keep(await this.reminds(), failed ? Date.now() + 6e4 : Infinity);
  }
  async fetch(req) {
    if (new URL(req.url).pathname === '/remind') return Response.json(await this.remind(req));
    const now = Date.now(), log = ((await this.box.get('log')) || []).filter(h => now - h.t < 30 * 6e4);
    if (req.method === 'POST') await this.box.put('log', [...log, { ...await req.json(), t: now }].slice(-REMEMBER));
    return Response.json(log);
  }
}
const chat = async (env, add) => {
  if (!env.CHAT) return [];
  try { return await (await env.CHAT.get(env.CHAT.idFromName('me')).fetch('https://chat/', add && { method: 'POST', body: JSON.stringify(add) })).json(); }
  catch (e) { console.error('chat', e.message); return []; } // 記不得也要能回答
};

// 讀取或修改提醒
async function remind(env, change) {
  if (!env.CHAT) return change ? { error: '還不能設提醒。' } : [];
  return (await env.CHAT.get(env.CHAT.idFromName('me')).fetch('https://chat/remind', change && { method: 'POST', body: JSON.stringify(change) })).json();
}

// ---------- LINE ----------
export async function signed(secret, body, signature) {
  try {
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
    return await crypto.subtle.verify('HMAC', key, Uint8Array.from(atob(signature), c => c.charCodeAt(0)), body);
  } catch { return false; }
}
async function line(token, path, body) {
  const r = await fetch(LINE + path, { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!r.ok) console.error(path, r.status, await r.text());
}
// 15 分鐘就失效的臨時 token，不用另外保存長期的
async function lineToken(env) {
  const t = await fetch(LINE + '/oauth2/v3/token', { method: 'POST', body: new URLSearchParams({ grant_type: 'client_credentials', client_id: env.CHANNEL_ID, client_secret: env.LINE_SECRET }) });
  if (!t.ok) throw Error('token ' + t.status);
  return (await t.json()).access_token;
}
async function handle(env, e) {
  if (!e.replyToken || e.source?.type !== 'user' || !(e.type === 'message' || e.type === 'postback')) return;
  const access_token = await lineToken(env), user = e.source.userId;
  let message;
  if (!env.OWNER_ID) message = say(`還差一步：把下面這串存成 OWNER_ID\n${user}`);
  else if (user !== env.OWNER_ID) message = say('這是私人的課表小幫手，只有主人能用。');
  else {
    const [history] = await Promise.all([chat(env), line(access_token, '/v2/bot/chat/loading/start', { chatId: user, loadingSeconds: 30 })]);
    try { message = await answer(env, e, today(), access_token, history); }
    catch (x) { console.error(x.message); message = say('出了點問題，請等一下再試一次。'); }
  }
  await line(access_token, '/v2/bot/message/reply', { replyToken: e.replyToken, messages: [message] });
  const said = e.type === 'postback' ? (e.postback.data === 'no' ? '（按了不要）' : '（按了確定）') : e.message.text;
  if (user === env.OWNER_ID && said) await chat(env, { u: said.slice(0, 300), a: (message.text || `（請使用者按按鈕確認）${message.template.text}`).slice(0, 400) });
}

export default {
  async fetch(req, env, ctx) {
    if (new URL(req.url).pathname === '/sent') return new Response(await env.USAGE?.get(SENT) || '還沒傳過');
    if (req.method !== 'POST') return new Response('課表 AI 運作中');
    const body = await req.arrayBuffer();
    if (!env.LINE_SECRET || !await signed(env.LINE_SECRET, body, req.headers.get('x-line-signature') || '')) return new Response('bad signature', { status: 401 });
    const { events = [] } = JSON.parse(new TextDecoder().decode(body));
    ctx.waitUntil(Promise.all(events.map(e => handle(env, e).catch(x => console.error(x.message)))));
    return new Response('ok');
  },
  // 時間到了 Cloudflare 會自己執行這裡
  async scheduled(event, env) { console.log(await morning(env, today(event.scheduledTime))); },
};
