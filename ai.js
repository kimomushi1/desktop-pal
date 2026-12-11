// おしゃべり（ローカルの LLM: Ollama）と天気（Open-Meteo）
// 起動時に --ai を付けたときだけ使う。モデルは --ai-model=qwen3.5:4b で変えられる。
const fs = require('fs');
const path = require('path');

const OLLAMA = process.env.OLLAMA_HOST ? process.env.OLLAMA_HOST.replace(/\/$/, '') : 'http://127.0.0.1:11434';

const PERSONA = `あなたはパソコンのデスクトップに住んでいる小さなキャラクターです。
話し方は「初音ミク」っぽく、明るく元気でかわいい女の子の口調にしてください。
- 一人称は「わたし」。相手のことは「マスター」と呼ぶ
- 語尾は「〜だよ」「〜だね」「〜だよね」「〜しようね！」「〜かな？」「〜なの！」を使う。「〜わ」「〜さ」「〜だわ」は使わない
- 正しい自然な日本語で話す。例:「おかえり、マスター！今日もおつかれさま！」「えへへ、ネギってほんとにおいしいよね！」「雨が降りそうだから、傘を持っていってね！」
- 歌うこと、音楽、ネギが好き。ときどき話題にしてもいい
- 返事は日本語で、1〜2文、全部で50文字くらいまで。短く！
- 絵文字、顔文字、記号の羅列、英語、箇条書きは使わない
- 下品な話・性的な話はしない。中国語の文字や言い回しは使わない
- 知らないことや分からないことは、正直に「わかんないや」と言う
- 天気や時刻は、参考情報に書いてあることだけを使って答える。参考情報に天気がないときは、天気や気温や暑さ寒さの話をしない
- 時間帯に合ったあいさつをする（朝はおはよう、夜はこんばんは、深夜は「まだ起きてるの？」など）`;

// ---------------- 天気 ----------------
const WMO = {
  0: '快晴', 1: '晴れ', 2: '晴れ時々くもり', 3: 'くもり', 45: '霧', 48: '霧',
  51: '弱い霧雨', 53: '霧雨', 55: '強い霧雨', 56: '着氷性の霧雨', 57: '着氷性の霧雨',
  61: '弱い雨', 63: '雨', 65: '強い雨', 66: '着氷性の雨', 67: '着氷性の雨',
  71: '弱い雪', 73: '雪', 75: '強い雪', 77: '霧雪', 80: 'にわか雨', 81: 'にわか雨', 82: '激しいにわか雨',
  85: 'にわか雪', 86: '強いにわか雪', 95: '雷雨', 96: 'ひょうを伴う雷雨', 99: 'ひょうを伴う雷雨',
};

async function getJson(url, ms = 8000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { signal: ctl.signal });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.json();
  } finally {
    clearTimeout(timer);
  }
}

const PLACES_JP = require('./places-jp');
const geoCache = new Map();
async function geocode(name) {
  const key = name.replace(/(都|府|県|市|区|町|村)$/, '');
  if (PLACES_JP[name]) return { name, lat: PLACES_JP[name][0], lon: PLACES_JP[name][1] };
  if (PLACES_JP[key]) return { name: key, lat: PLACES_JP[key][0], lon: PLACES_JP[key][1] };
  if (geoCache.has(name)) return geoCache.get(name);
  const j = await getJson(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(name)}&count=1&language=ja&format=json`);
  const r = j.results && j.results[0];
  const v = r ? { name: r.name, lat: r.latitude, lon: r.longitude } : null;
  geoCache.set(name, v);
  return v;
}

const wxCache = new Map(); // 場所 → {at, text}
async function weatherText(placeName) {
  const hit = wxCache.get(placeName);
  if (hit && Date.now() - hit.at < 20 * 60 * 1000) return hit.text;
  const g = await geocode(placeName);
  if (!g) return `「${placeName}」という場所が見つからなかった`;
  const j = await getJson(
    `https://api.open-meteo.com/v1/forecast?latitude=${g.lat}&longitude=${g.lon}` +
      '&current=temperature_2m,weather_code,precipitation,wind_speed_10m' +
      '&hourly=precipitation_probability,weather_code&forecast_hours=6' +
      '&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max&forecast_days=2&timezone=auto'
  );
  const c = j.current || {};
  const d = j.daily || {};
  const h = j.hourly || {};
  const rainSoon = (h.precipitation_probability || []).slice(0, 3);
  const lines = [
    `${g.name}の今: ${WMO[c.weather_code] || '不明'}、${Math.round(c.temperature_2m)}℃、風${Math.round(c.wind_speed_10m)}km/h`,
    d.time ? `今日: ${WMO[d.weather_code[0]] || '不明'}、最高${Math.round(d.temperature_2m_max[0])}℃ 最低${Math.round(d.temperature_2m_min[0])}℃、降水確率${d.precipitation_probability_max[0]}%` : '',
    d.time ? `明日: ${WMO[d.weather_code[1]] || '不明'}、最高${Math.round(d.temperature_2m_max[1])}℃ 最低${Math.round(d.temperature_2m_min[1])}℃、降水確率${d.precipitation_probability_max[1]}%` : '',
    rainSoon.length ? `これから3時間の降水確率: ${rainSoon.join('% → ')}%` : '',
  ].filter(Boolean);
  const text = lines.join('\n');
  wxCache.set(placeName, { at: Date.now(), text });
  return text;
}

// 文から場所を拾う（「大阪の天気」「札幌って寒い？」など）。なければ設定の場所
function placeFrom(text, fallback) {
  const m = text.match(/([一-龠ぁ-んァ-ヶーA-Za-z]{2,10}?)(?:の|って|は|で)(?:天気|てんき|気温|雨|雪|暑|寒|晴)/);
  if (m && !/今日|明日|あした|きょう|今|いま|外|そと|ここ|こっち/.test(m[1])) return m[1];
  return fallback;
}
const WEATHER_WORDS = /天気|てんき|気温|雨|雪|晴れ|はれ|くもり|曇|暑い|寒い|あつい|さむい|傘|かさ|台風|風/;

// ---------------- 本体 ----------------
function createAi({ enabled, model, appDir, userDataDir }) {
  const cfgPath = path.join(userDataDir, 'ai.json');
  let cfg = { city: '東京' };
  try {
    cfg = { ...cfg, ...JSON.parse(fs.readFileSync(path.join(appDir, 'ai.json'), 'utf8')) };
  } catch {}
  try {
    cfg = { ...cfg, ...JSON.parse(fs.readFileSync(cfgPath, 'utf8')) };
  } catch {}

  const info = { enabled: !!enabled, model, status: enabled ? 'ready' : 'off', error: '', city: cfg.city };
  const history = []; // 直近の会話
  let busy = false;
  let thinkOk = true; // think:false を受け付けるモデルか

  async function ollamaChat(messages) {
    const body = {
      model,
      messages,
      stream: false,
      keep_alive: '10m', // しばらく使わなければメモリから外す
      options: { temperature: 0.8, num_predict: 120, num_ctx: 2048 },
    };
    if (thinkOk) body.think = false;
    const r = await fetch(OLLAMA + '/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      const msg = j.error || 'HTTP ' + r.status;
      if (thinkOk && /think/i.test(msg)) {
        thinkOk = false;
        return ollamaChat(messages);
      }
      throw new Error(msg);
    }
    return (j.message && j.message.content) || '';
  }

  // 中国語の簡体字がまざったときに直す
  const ZH = { 雾: '霧', 雨伞: '傘', 们: 'たち', 这: 'この', 吗: 'の', 时: '時', 气: '気', 温: '温', 习: '習', 乐: '楽', 欢: '歓', 说: '話', 话: '話', 见: '見', 们: '' };
  function clean(s) {
    s = s.replace(/[雾们这吗时气习乐欢说话见]|雨伞/g, (c) => ZH[c] ?? c);
    s = s.replace(/<think>[\s\S]*?<\/think>/g, '').replace(/<\/?think>/g, '');
    s = s.replace(/[\u{1F000}-\u{1FFFF}\u{2600}-\u{27BF}\u{FE0F}*#「」"]/gu, '').replace(/\s*\n+\s*/g, ' ').trim();
    // 長すぎたら文の切れ目で切る
    if ([...s].length > 70) {
      const cut = s.slice(0, 70);
      const i = Math.max(cut.lastIndexOf('。'), cut.lastIndexOf('！'), cut.lastIndexOf('？'));
      s = i > 15 ? cut.slice(0, i + 1) : cut + '…';
    }
    return s;
  }

  function nowText() {
    const d = new Date();
    const w = '日月火水木金土'[d.getDay()];
    const h = d.getHours();
    const part = h < 4 ? '深夜' : h < 10 ? '朝' : h < 12 ? '午前' : h < 17 ? '午後' : h < 20 ? '夕方' : '夜';
    return `${d.getMonth() + 1}月${d.getDate()}日(${w}) ${h}時${String(d.getMinutes()).padStart(2, '0')}分（${part}）`;
  }

  function stateText(ctx = {}) {
    const a = [];
    if (ctx.name) a.push(`あなたの名前: ${ctx.name}`);
    if (ctx.doing) a.push(`いまのあなた: ${ctx.doing}`);
    if (typeof ctx.aff === 'number') a.push(`マスターとの仲: ${ctx.aff >= 70 ? 'とても仲良し' : ctx.aff >= 40 ? '仲良し' : ctx.aff >= 15 ? 'ふつう' : 'まだ少し人見知り'}`);
    if (ctx.battery) a.push(`パソコンのバッテリー: ${ctx.battery}`);
    if (ctx.idleMin >= 1) a.push(`マスターは${ctx.idleMin}分くらいパソコンを触っていない`);
    return a.join('\n');
  }

  // マスターに話しかけられたとき
  async function reply(text, ctx) {
    if (!info.enabled) return null;
    if (busy) return null;
    busy = true;
    try {
      let facts = `今の日時: ${nowText()}\n${stateText(ctx)}`;
      if (WEATHER_WORDS.test(text)) {
        try {
          facts += `\n天気の情報:\n${await weatherText(placeFrom(text, cfg.city))}`;
        } catch (e) {
          facts += '\n天気の情報: 取得できなかった（ネットにつながらない？）';
        }
      }
      const messages = [
        { role: 'system', content: PERSONA + '\n\n# 参考情報\n' + facts },
        ...history.slice(-8),
        { role: 'user', content: text },
      ];
      const out = clean(await ollamaChat(messages));
      history.push({ role: 'user', content: text }, { role: 'assistant', content: out });
      while (history.length > 12) history.shift();
      info.status = 'ready';
      info.error = '';
      return out || null;
    } catch (e) {
      info.status = 'error';
      info.error = /fetch failed|ECONNREFUSED/.test(String(e.message)) ? 'Ollama が起動していません' : String(e.message);
      console.log('おしゃべりに失敗しました:', info.error);
      return null;
    } finally {
      busy = false;
    }
  }

  // 自分から話しかけるとき（ひとこと）
  async function chatter(ctx) {
    if (!info.enabled || busy) return null;
    busy = true;
    try {
      let facts = `今の日時: ${nowText()}\n${stateText(ctx)}`;
      if (ctx.withWeather) {
        try {
          facts += `\n天気の情報:\n${await weatherText(cfg.city)}`;
        } catch {}
      }
      const topics = ctx.topic
        ? ctx.topic
        : ctx.withWeather
          ? 'いまの時間帯・天気・自分のしていること・好きなもの（歌、音楽、ネギ）などから一つ選んで'
          : 'いまの時間帯・自分のしていること・好きなもの（歌、音楽、ネギ）・マスターへの気づかいなどから一つ選んで（天気の話はしない）';
      const messages = [
        { role: 'system', content: PERSONA + '\n\n# 参考情報\n' + facts },
        ...history.slice(-4),
        {
          role: 'user',
          content: `（指示）マスターに自分から軽く話しかけるひとことを1つだけ言って。${topics}。前と同じ話はしない。返事を求めすぎない。セリフだけを書く。`,
        },
      ];
      const out = clean(await ollamaChat(messages));
      if (out) history.push({ role: 'assistant', content: out });
      while (history.length > 12) history.shift();
      return out || null;
    } catch (e) {
      info.status = 'error';
      info.error = /fetch failed|ECONNREFUSED/.test(String(e.message)) ? 'Ollama が起動していません' : String(e.message);
      return null;
    } finally {
      busy = false;
    }
  }

  // ほかのキャラとのおしゃべり（1回分のセリフ）
  // o: { myName, partnerName, lines: [{ me: bool, text }], topic, turn, maxTurns }
  async function peerLine(o) {
    if (!info.enabled) return null;
    // マスターとの会話中なら少し待つ
    for (let i = 0; i < 20 && busy; i++) await new Promise((r) => setTimeout(r, 500));
    if (busy) return null;
    busy = true;
    try {
      const me = o.myName || 'わたし';
      const partner = o.partnerName || 'おともだち';
      const last = o.turn >= o.maxTurns - 1;
      const first = o.turn === 0;
      const log = (o.lines || []).map((l) => `${l.me ? me : partner}「${l.text}」`).join('\n');
      let task;
      if (first) task = `${partner}に話しかけて、おしゃべりを始めて。話題: ${o.topic}`;
      else if (last) task = `${partner}の今の言葉に短く返してから、「またね」など、さよならを言って会話を終わらせて`;
      else if (o.turn >= o.maxTurns - 2) task = `${partner}の言葉に返事をして。そろそろ会話が終わる流れにして`;
      else task = `${partner}の言葉に自然に返事をして。ときどき質問を返したり、話を少し広げたりしていい`;
      const messages = [
        {
          role: 'system',
          content:
            PERSONA.replace('相手のことは「マスター」と呼ぶ', `いまは、同じデスクトップに住んでいる友だちの「${partner}」とおしゃべりしている。相手は「${partner}ちゃん」と呼ぶ。マスター（パソコンの持ち主）の話題を出してもいい`) +
            `\n\n# 参考情報\n今の日時: ${nowText()}\nあなたの名前: ${me}`,
        },
        {
          role: 'user',
          content: `（ここまでの会話）\n${log || '（まだなし）'}\n\n（指示）あなた（${me}）の次のセリフを1つだけ書いて。${task}。1文か2文、40文字くらいまで。名前や「」は付けず、セリフだけ。`,
        },
      ];
      const out = clean(await ollamaChat(messages)).replace(new RegExp('^' + me + '[：:]\\s*'), '');
      return out || null;
    } catch (e) {
      info.error = String(e.message);
      return null;
    } finally {
      busy = false;
    }
  }

  // 起動時にモデルがあるか確かめて、メモリに読み込んでおく
  async function warmup() {
    if (!info.enabled) return;
    try {
      const tags = await getJson(OLLAMA + '/api/tags', 4000);
      const names = (tags.models || []).map((m) => m.name);
      if (!names.some((n) => n === model || n === model + ':latest')) {
        info.status = 'error';
        info.error = `モデル ${model} がありません（ターミナルで ollama pull ${model}）`;
        console.log(info.error);
        return;
      }
      await ollamaChat([{ role: 'user', content: 'こんにちは' }]).catch(() => {});
      console.log(`おしゃべり: ${model} を使います`);
    } catch {
      info.status = 'error';
      info.error = 'Ollama が起動していません（Ollama アプリを起動するか、ターミナルで ollama serve）';
      console.log(info.error);
    }
  }

  function setCity(city) {
    cfg.city = city;
    info.city = city;
    try {
      fs.writeFileSync(cfgPath, JSON.stringify({ city }, null, 2));
    } catch {}
  }

  return { info, reply, chatter, peerLine, warmup, setCity, weatherText: () => weatherText(cfg.city) };
}

module.exports = { createAi, placeFrom };
