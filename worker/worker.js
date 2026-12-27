// LINE 上的課表 AI，跑在 Cloudflare Workers 免費版。
// 課表和日期都由程式算好，AI 只負責聽懂問題和回答；新增前一定先問過本人。

// ========== 想改 AI 的個性或模型，改這裡 ==========
const STYLE = '用繁體中文，像同學聊天一樣簡短，最多五行。不要用 Markdown 符號。';
// 第一個失敗就換第二個。後面是每一百萬個 token 的點數：[讀進去的, 寫出來的]，換模型時要一起改
// 查費率：https://developers.cloudflare.com/workers-ai/platform/pricing/
const MODELS = { '@cf/google/gemma-4-26b-a4b-it': [9091, 27273], '@cf/zai-org/glm-4.7-flash': [5500, 36400] };
const FREE = 10000; // 每天免費的點數，台北早上 8 點重新計算
const DAYS_AHEAD = 21; // 給 AI 看未來幾天
// ==================================================

const LINE = 'https://api.line.me';
const W = '日一二三四五六';
const HELP = '你可以這樣問我：\n・明天有什麼課？\n・星期三第一節在哪間教室？\n・最近有什麼考試？\n\n也可以直接新增：\n・下週三考微積分第三章\n・星期五要交國文作業\n\n打「用量」可以看 AI 還剩多少。';

// ---------- 日期（都用台北時間的 YYYY-MM-DD 字串） ----------
export const today = (now = Date.now()) => new Date(now + 8 * 36e5).toISOString().slice(0, 10);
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

function classes(data, term, weekday) {
  const at = Object.fromEntries(data.periods.map(p => [p.n, p])), out = [];
  for (const c of data.courses.filter(c => c.term === term && c.day === weekday).sort((a, b) => a.start - b.start)) {
    const p = out.at(-1);
    if (p && p.name === c.name && p.room === c.room && p.end + 1 === c.start && c.start !== 5) p.end = c.end;
    else out.push({ ...c });
  }
  return out.map(c => `${at[c.start].start && at[c.end].end ? `${at[c.start].start}-${at[c.end].end} ` : ''}${c.name}${c.room && ' ' + c.room}（第${c.start === c.end ? c.start : c.start + '-' + c.end}節）`);
}

// 只上某一天的課，例如補課
const extras = (data, ok) => (data.extras || []).filter(x => ok(x.date)).sort((a, b) => a.date + a.start < b.date + b.start ? -1 : 1);
const extraText = x => `${x.start}-${x.end} ${x.name}${x.room && ' ' + x.room}（只有這天）`;

function dayInfo(data, d) {
  const { note, list } = regular(data, d), more = extras(data, x => x === d).map(extraText);
  return more.length ? { note: '', list: [...(list.length ? list : [note]), ...more] } : { note, list };
}
function regular(data, d) {
  const holiday = data.holidays.find(h => h.date === d);
  if (holiday) return { note: `放假：${holiday.name}`, list: [] };
  const term = termOf(data, d);
  if (!term) return { note: '不在學期中，沒有課', list: [] };
  if (!data.courses.some(c => c.term === term.name)) return { note: '這學期的課表沒有輸入，不知道有什麼課', list: [] };
  const list = classes(data, term.name, dow(d) || 7);
  return { note: list.length ? '' : '沒有課', list };
}

export function dayText(data, items, d, label) {
  const { note, list } = dayInfo(data, d), due = (items || []).filter(q => q.date === d);
  const lines = [`${label ? label + ' ' : ''}${md(d)}`, ...(list.length ? list : [note])];
  for (const q of due) lines.push(`${q.hw ? '要交' : '小考'}：${q.course}${q.note ? '，' + q.note : ''}`);
  for (const e of data.exams) if (e.start <= d && d <= e.end) lines.push(`${e.name}進行中`);
  if (!items) lines.push('（現在讀不到小考和功課）');
  return lines.join('\n');
}

export function dueText(data, items, now) {
  const all = [
    ...(items || []).filter(q => q.hw || q.date >= now).map(q => ({ d: q.date, t: `${q.course} ${q.hw ? '功課' : '小考'}${q.note ? '，' + q.note : ''}` })),
    ...data.exams.filter(e => e.end >= now).map(e => ({ d: e.start, t: `${e.name}（到 ${md(e.end)}）` })),
  ].sort((a, b) => a.d < b.d ? -1 : 1);
  const lines = all.map(x => { const n = gap(now, x.d); return `${md(x.d)} ${x.t}，${n > 0 ? `還有 ${n} 天` : n ? '已經開始或過期' : '就是今天'}`; });
  if (!items) lines.push('（現在讀不到小考和功課）');
  return lines.join('\n') || '目前沒有考試或功課。';
}

const weekText = (data, term) => [1, 2, 3, 4, 5, 6, 7].map(n => [n, classes(data, term, n)]).filter(([, l]) => l.length)
  .map(([n, l]) => `星期${W[n % 7]}\n${l.join('\n')}`).join('\n\n');

// 「下週三」這種說法先算好，AI 查表就不會算錯
function dayName(now, d) {
  const n = gap(now, d), monday = plus(now, -((dow(now) || 7) - 1)), week = Math.floor(gap(monday, d) / 7);
  return [['今天', '明天', '後天'][n], ['這週', '下週', '下下週'][week] && ['這週', '下週', '下下週'][week] + W[dow(d)]].filter(Boolean).join('、');
}

export function prompt(data, items, now) {
  const days = Array.from({ length: DAYS_AHEAD + 1 }, (_, i) => plus(now, i)).map(d => {
    const { note, list } = dayInfo(data, d);
    return `${d} ${dayName(now, d)}：${list.length ? list.join('；') : note}`;
  });
  return `你是大學生的課表小幫手。${STYLE}
只能根據下面的資料回答，資料沒有的就說不知道，不要自己編。

今天是 ${now} 星期${W[dow(now)]}。

【接下來每一天的課】
${days.join('\n')}

${termsLeft(data, now).map(t => `【${t.name} 學期的整週課表，${t.start} 到 ${t.end}${t.start > now ? '，還沒開始' : '，就是現在這學期'}】\n${weekText(data, t.name)}`).join('\n\n')}

【考試、小考和功課】
${dueText(data, items, now)}

【可以用的科目】${termsLeft(data, now).map(t => `${t.name}：${names(data, t.start).join('、')}`).join('\n')}

只輸出一個 JSON 物件，不要有其他文字：
- 一般問題：{"do":"answer","reply":"你的回答"}
- 使用者說他有小考要記下來：{"do":"quiz","course":"科目","date":"YYYY-MM-DD","note":"範圍，沒有就空字串"}
- 使用者說他有功課、作業或報告要記下來：{"do":"hw","course":"科目","date":"繳交日期 YYYY-MM-DD","note":"內容，沒有就空字串"}
只是在問問題時一律用 answer。日期要查上面的表，不要自己算。新增時缺少科目或日期，就用 answer 問清楚。你不能修改或刪除資料，被要求時請他打開後台。`;
}

// ---------- 讀資料 ----------
async function get(url, key) {
  const r = await fetch(url, { headers: { 'User-Agent': 'csie-timetable', ...(key && { Authorization: 'Bearer ' + key }) } });
  if (!r.ok) throw Error(`${new URL(url).host} ${r.status}`);
  return r.json();
}
const owner = env => env.REPO.split('/')[0].toLowerCase();
const site = env => `https://${owner(env)}.github.io/${env.REPO.split('/')[1]}/`;

export function parseIssue(env, x) {
  if (x.pull_request || x.user?.login?.toLowerCase() !== owner(env)) return null; // 別人開的不算
  const f = Object.fromEntries([...(x.body || '').matchAll(/^(科目|日期|範圍|繳交|內容)[：:][ \t]*(.*?)\s*$/gm)].map(m => [m[1], m[2]]));
  const hw = !!f['繳交'], date = f['繳交'] || f['日期'] || '';
  return f['科目'] && realDate(date) ? { course: f['科目'], date, note: f[hw ? '內容' : '範圍'] || '', hw } : null;
}
async function load(env) {
  const [data, items] = await Promise.all([
    get(site(env) + 'data.json'),
    // 讀不到時回傳 null，才不會誤報「沒有功課」
    get(`https://api.github.com/repos/${env.REPO}/issues?state=open&per_page=100`, env.GITHUB_KEY)
      .then(l => l.map(x => parseIssue(env, x)).filter(Boolean)).catch(e => (console.error('issues', e.message), null)),
  ]);
  return { data, items };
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

async function ask(env, system, text) {
  let last;
  for (const [model, rate] of Object.entries(MODELS)) try {
    const out = await env.AI.run(model, {
      messages: [{ role: 'system', content: system }, { role: 'user', content: text }],
      max_completion_tokens: 1500, temperature: 0.2, chat_template_kwargs: { enable_thinking: false },
    });
    await count(env, rate, out?.usage);
    const r = readJson(out);
    if (r.do === 'quiz' || r.do === 'hw' || (r.do === 'answer' && typeof r.reply === 'string' && r.reply.trim())) return r;
    throw Error('AI 的格式不對');
  } catch (e) { last = e; console.error(model, e.message); }
  throw last;
}

// ---------- 回覆 ----------
const say = text => ({ type: 'text', text: text.slice(0, 4900) });

function confirm(data, r, now) {
  const date = String(r.date || ''), courses = names(data, realDate(date) && date >= now ? date : now), hw = r.do === 'hw', kind = hw ? '功課' : '小考';
  const wanted = String(r.course || '').trim();
  // 只說「微積分」，或 AI 挑到別學期的「微積分(二)」，都換成那學期的
  const base = wanted.replace(/[(（].*/, '');
  const course = courses.find(c => c === wanted) || courses.find(c => base && (c.startsWith(base) || base.startsWith(c.replace(/\(.*/, ''))));
  if (!course) return say(`是哪一科的${kind}？\n${courses.join('、')}`);
  if (!realDate(date) || date < now || gap(now, date) > 365) return say(`${course}的${kind}是哪一天？請連日期一起再說一次，例如「1/6 考${course}」。`);
  const note = String(r.note || '').replace(/\s+/g, ' ').trim().slice(0, 60);
  return {
    type: 'template', altText: `要新增${course}${kind}嗎？`,
    template: {
      type: 'confirm', text: `要新增這項${kind}嗎？\n科目：${course}\n${hw ? '繳交' : '日期'}：${md(date)}${note ? `\n${hw ? '內容' : '範圍'}：${note}` : ''}`,
      actions: [
        { type: 'postback', label: '新增', displayText: '新增', data: JSON.stringify([hw ? 'hw' : 'quiz', course, date, note]) },
        { type: 'postback', label: '不要', displayText: '不要', data: 'no' },
      ],
    },
  };
}

async function save(env, raw) {
  if (raw === 'no') return say('好，沒有新增。');
  const [kind, c, d, n] = JSON.parse(raw), hw = kind === 'hw', t = hw ? '功課' : '小考', title = `${t}：${c} ${d}`;
  if (!env.GITHUB_KEY) return say(`還沒設定 GitHub 鑰匙，請到這裡新增：\n${site(env)}#${kind}`);
  const api = `https://api.github.com/repos/${env.REPO}/issues`;
  const body = hw ? `科目：${c}\n繳交：${d}\n內容：${n}` : `科目：${c}\n日期：${d}\n範圍：${n}`;
  // 連按兩次「新增」也只會有一筆
  if ((await get(api + '?state=open&per_page=100', env.GITHUB_KEY)).some(x => x.title === title && (x.body || '').replace(/\r/g, '').trim() === body.trim())) return say('這一項已經有了。');
  const r = await fetch(api, { method: 'POST', headers: { 'User-Agent': 'csie-timetable', Authorization: 'Bearer ' + env.GITHUB_KEY, 'Content-Type': 'application/json' }, body: JSON.stringify({ title, body }) });
  if (!r.ok) throw Error('GitHub ' + r.status);
  return say('收到，新增完成後會再傳一則確認給你。');
}

export async function answer(env, e, now = today(), token = '') {
  if (e.type === 'postback') return save(env, e.postback.data);
  if (e.message.type !== 'text') return say('我只看得懂文字。\n\n' + HELP);
  const text = e.message.text.trim().slice(0, 500);
  if (env.USAGE && text.length <= 20 && /用量|額度/.test(text)) return say(await usage(env, token));
  const { data, items } = await load(env);
  // 常用的問法不經過 AI，又快又不會錯
  const word = text.replace(/[\s?？!！。]/g, '').replace(/(有)?(什麼|哪些)課$|的課$|課表$/, '') || '課表';
  const near = { 今天: 0, 今日: 0, 明天: 1, 後天: 2 }[word];
  if (near !== undefined) return say(dayText(data, items, plus(now, near), word));
  if (/^(課表|整週|這週|本週)$/.test(word)) {
    const t = termsLeft(data, now)[0];
    return say(t ? `${t.name} 課表${t.start > now ? `（${md(t.start)} 開始）` : ''}\n\n${weekText(data, t.name)}${extras(data, d => d >= now).map(x => `\n\n${md(x.date)}\n${extraText(x)}`).join('')}` : '還沒有輸入課表。');
  }
  if (/^(小考|功課|作業|考試|期中考|期末考|行事曆)$/.test(word)) return say(dueText(data, items, now));
  if (/^(說明|幫助|help|你好|嗨|hi)$/i.test(word)) return say(HELP);
  let r;
  try { r = await ask(env, prompt(data, items, now), text); }
  catch { return say(`AI 現在沒辦法回答，可能是今天的免費額度用完了，早上 8 點會恢復。\n打「今天」「明天」「課表」「考試」還是可以查。`); }
  return r.do === 'answer' ? say(r.reply.trim()) : confirm(data, r, now);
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
async function handle(env, e) {
  if (!e.replyToken || e.source?.type !== 'user' || !(e.type === 'message' || e.type === 'postback')) return;
  // 15 分鐘就失效的臨時 token，不用另外保存長期的
  const t = await fetch(LINE + '/oauth2/v3/token', { method: 'POST', body: new URLSearchParams({ grant_type: 'client_credentials', client_id: env.CHANNEL_ID, client_secret: env.LINE_SECRET }) });
  if (!t.ok) return console.error('token', t.status);
  const { access_token } = await t.json(), user = e.source.userId;
  let message;
  if (!env.OWNER_ID) message = say(`還差一步：把下面這串存成 OWNER_ID\n${user}`);
  else if (user !== env.OWNER_ID) message = say('這是私人的課表小幫手，只有主人能用。');
  else {
    await line(access_token, '/v2/bot/chat/loading/start', { chatId: user, loadingSeconds: 20 });
    try { message = await answer(env, e, today(), access_token); }
    catch (x) { console.error(x.message); message = say('出了點問題，請等一下再試一次。'); }
  }
  await line(access_token, '/v2/bot/message/reply', { replyToken: e.replyToken, messages: [message] });
}

export default {
  async fetch(req, env, ctx) {
    if (req.method !== 'POST') return new Response('課表 AI 運作中');
    const body = await req.arrayBuffer();
    if (!env.LINE_SECRET || !await signed(env.LINE_SECRET, body, req.headers.get('x-line-signature') || '')) return new Response('bad signature', { status: 401 });
    const { events = [] } = JSON.parse(new TextDecoder().decode(body));
    ctx.waitUntil(Promise.all(events.map(e => handle(env, e).catch(x => console.error(x.message)))));
    return new Response('ok');
  },
};
