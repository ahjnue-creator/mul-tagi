// 물타기 계산기 시세 중계 서버 (Cloudflare Worker)
// - 한국투자증권 Open API의 "주식 현재가 시세" 조회만 중계합니다. 주문·잔고 기능은 없습니다.
// - 설정(Settings → Variables and Secrets)에 아래 3개를 Secret으로 넣어 주세요.
//     APP_KEY      : 한국투자증권 실전투자 앱키
//     APP_SECRET   : 한국투자증권 실전투자 앱시크릿
//     ACCESS_CODE  : 계산기에서 넣을 접속 코드 (직접 정한 아무 문자열)
// - 미국 주식은 'NAS:SOXL'처럼 거래소코드:티커로 조회합니다 (NAS 나스닥, NYS 뉴욕, AMS 아멕스).
// - /master?m=kospi|kosdaq|nas|nys|ams : 한국투자증권 종목정보파일(zip)을 그대로 전달합니다 (12시간 캐시).
// - /holiday : 오늘부터 며칠 동안의 국내 개장일 여부
// - /chart?code=005930&t=1m|D|W|M|Y : 봉 차트(시가·고가·저가·종가·거래량). 미국 종목은 원화로 바꿔서 보냅니다.
// - 선택: ALLOWED_ORIGINS 변수에 허용할 사이트 주소를 쉼표로 넣을 수 있습니다.

const KIS = 'https://openapi.koreainvestment.com:9443';
const DEFAULT_ORIGINS = 'https://ahjnue-creator.github.io';
const TOKEN_KEY = 'https://kis-token.cache/v1';
const MASTER = {
  kospi: 'https://new.real.download.dws.co.kr/common/master/kospi_code.mst.zip',
  kosdaq: 'https://new.real.download.dws.co.kr/common/master/kosdaq_code.mst.zip',
  nas: 'https://new.real.download.dws.co.kr/common/master/nasmst.cod.zip',
  nys: 'https://new.real.download.dws.co.kr/common/master/nysmst.cod.zip',
  ams: 'https://new.real.download.dws.co.kr/common/master/amsmst.cod.zip',
};

function cors(origin, env) {
  const list = (env.ALLOWED_ORIGINS || DEFAULT_ORIGINS).split(',').map(s => s.trim());
  const ok = list.includes(origin);
  return {
    'Access-Control-Allow-Origin': ok ? origin : list[0],
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'X-Access-Code, Content-Type',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}

function json(body, status, headers) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
  });
}

// 토큰은 메모리 → 캐시 → 저장칸 순서로 찾고, 없을 때만 새로 발급한다 (예약 실행과 앱이 같은 토큰을 쓰도록 저장칸에서 공유).
// 한투가 토큰이 만료·무효라고 답하면 그 토큰을 버리고 새로 발급한다 (1분에 한 번까지)
let TOK = null, BADTOK = '', REISS = 0, TOKP = null;
const tokErr = b => /EGW0012[1-3]/.test(String((b && (b.msg_cd || b.code)) || '')) || /(만료|유효하지).{0,8}token/i.test(String((b && (b.msg1 || b.error)) || ''));
const usable = t => t && t.token && t.token !== BADTOK && t.exp > Date.now() + 60_000;
async function getToken(env, ctx) {
  if (usable(TOK)) return TOK.token;
  if (!TOKP) TOKP = newToken(env, ctx).finally(() => { TOKP = null; });
  return TOKP;
}
async function newToken(env, ctx) {
  const hit = await caches.default.match(TOKEN_KEY);
  if (hit) { const t = await hit.json(); if (usable(t)) { TOK = t; return t.token; } }
  try { const t = await box(env, 'token'); if (usable(t)) { TOK = t; return t.token; } } catch (e) {}
  if (BADTOK && Date.now() - REISS < 60_000) return BADTOK;
  REISS = Date.now();
  const r = await fetch(`${KIS}/oauth2/tokenP`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ grant_type: 'client_credentials', appkey: env.APP_KEY, appsecret: env.APP_SECRET }),
  });
  const b = await r.json().catch(() => ({}));
  if (!b.access_token) throw new Error('토큰 발급 실패: ' + (b.error_description || b.msg1 || r.status));
  if (b.access_token === BADTOK) BADTOK = '';
  const ttl = Math.max(600, (Number(b.expires_in) || 86400) - 600);
  const t = TOK = { token: b.access_token, exp: Date.now() + ttl * 1000 };
  ctx.waitUntil(Promise.all([
    caches.default.put(TOKEN_KEY, new Response(JSON.stringify(t), { headers: { 'Cache-Control': `max-age=${ttl}` } })),
    box(env, 'token', t),
  ].map(p => p.catch(() => {}))));
  return t.token;
}

// 통합(UN: KRX+넥스트레이드) 시세를 먼저 받고, 실패하면 KRX(J)로 다시 받는다
const NO_UN = new Map();   // 통합 시세가 없는 종목은 한동안 KRX로 바로 조회 (호출 수 절약)
// 밤(20시~다음 날 8시)·주말에는 현재가 조회가 정규장 종가를 준다. 넥스트장에서 거래된 종목은 그날 넥스트장 마지막 체결가로 바꾼다
const NXT_LAST = new Map();
async function nxtLast(code, token, env) {
  const c = NXT_LAST.get(code), now = Date.now();
  if (c && now - c.at < 1800e3) return c.v;
  const k = new Date(now + 9 * 3600e3), h = k.getUTCHours();
  let v = 0;
  for (let back = h < 20 ? 1 : 0; back < 9; back++) {
    const d = new Date(k.getTime() - back * 86400e3), w = d.getUTCDay();
    if (w === 0 || w === 6) continue;
    const date = d.toISOString().slice(0, 10).replace(/-/g, '');
    const b = await kisGet('/uapi/domestic-stock/v1/quotations/inquire-time-dailychartprice', 'FHKST03010230', { FID_COND_MRKT_DIV_CODE: 'UN', FID_INPUT_ISCD: code, FID_INPUT_HOUR_1: '200000', FID_INPUT_DATE_1: date, FID_PW_DATA_INCU_YN: 'Y', FID_FAKE_TICK_INCU_YN: '' }, token, env);
    const rows = (b.output2 || []).filter(o => o && o.stck_bsop_date === date && o.stck_cntg_hour);
    if (!rows.length) continue;                       // 휴장일
    const t = rows.filter(o => o.stck_cntg_hour > '153500' && +o.cntg_vol > 0 && +o.stck_prpr > 0).sort((a, b) => a.stck_cntg_hour < b.stck_cntg_hour ? 1 : -1)[0];
    v = t ? +t.stck_prpr : 0; break;
  }
  NXT_LAST.set(code, { at: now, v });
  return v;
}
function krNight() {
  const k = new Date(Date.now() + 9 * 3600e3), w = k.getUTCDay(), h = k.getUTCHours();
  return w === 0 || w === 6 || h >= 20 || h < 8;
}
async function price(code, token, env) {
  const r = await price0(code, token, env);
  if (r.error || !r.price || !krNight()) return r;
  let v = 0;
  try { v = await nxtLast(code, token, env); } catch (e) { if (/EGW00201|초당|너무 많아요/.test(String(e.message || e))) return { error: '조회가 너무 많아요', code: 'EGW00201' }; }
  if (!(v > 0) || v === r.price || Math.abs(v / r.price - 1) > .3) return r;
  const prev = r.price - r.diff, diff = v - prev;
  return { ...r, price: v, diff, rate: prev ? diff / prev * 100 : r.rate, nxt: 1 };
}
async function price0(code, token, env) {
  if ((NO_UN.get(code) || 0) > Date.now()) return price1(code, 'J', token, env);
  const r = await price1(code, 'UN', token, env);
  if (r.error && (tokErr(r) || /EGW00201|초당/.test(`${r.code} ${r.error}`))) return r;
  if (r.error || !r.price) { NO_UN.set(code, Date.now() + 3600e3); return price1(code, 'J', token, env); }
  return r;
}
async function price1(code, mkt, token, env) {
  const u = new URL(`${KIS}/uapi/domestic-stock/v1/quotations/inquire-price`);
  u.searchParams.set('FID_COND_MRKT_DIV_CODE', mkt);
  u.searchParams.set('FID_INPUT_ISCD', code);
  const r = await fetch(u, {
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      authorization: `Bearer ${token}`,
      appkey: env.APP_KEY,
      appsecret: env.APP_SECRET,
      tr_id: 'FHKST01010100',
      custtype: 'P',
    },
  });
  const b = await r.json().catch(() => ({}));
  if (tokErr(b)) BADTOK = token;
  if (b.rt_cd !== '0' || !b.output) return { error: b.msg1 || `HTTP ${r.status}`, code: b.msg_cd || '' };
  const o = b.output, n = k => Number(o[k]);
  return {
    price: n('stck_prpr'), diff: n('prdy_vrss'), rate: n('prdy_ctrt'), sign: o.prdy_vrss_sign,
    open: n('stck_oprc'), high: n('stck_hgpr'), low: n('stck_lwpr'), prev: n('stck_sdpr'), vol: n('acml_vol'),
  };
}

async function overseas(excd, sym, token, env) {
  const u = new URL(`${KIS}/uapi/overseas-price/v1/quotations/price-detail`);
  u.searchParams.set('AUTH', '');
  u.searchParams.set('EXCD', excd);
  u.searchParams.set('SYMB', sym);
  const r = await fetch(u, {
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      authorization: `Bearer ${token}`,
      appkey: env.APP_KEY,
      appsecret: env.APP_SECRET,
      tr_id: 'HHDFS76200200',
      custtype: 'P',
    },
  });
  const b = await r.json().catch(() => ({}));
  if (tokErr(b)) BADTOK = token;
  if (b.rt_cd !== '0' || !b.output) return { error: b.msg1 || `HTTP ${r.status}`, code: b.msg_cd || '' };
  const o = b.output, n = k => Number(o[k]) || 0;
  const last = n('last'), base = n('base'), fx = n('t_rate') || n('p_rate');
  if (!last) return { error: '시세가 없어요' };
  const diffUsd = base ? last - base : 0, rate = base ? diffUsd / base * 100 : 0;
  const krw = n('t_xprc') || last * fx;
  return { cur: 'USD', price: krw, diff: diffUsd * fx, rate, usd: last, diffUsd, fx, base, tvol: n('tvol') };
}
// 데이마켓(주간거래, 뉴욕 20:00~04:00 = 한국 10~18시, 서머타임 9~17시)은 거래소 코드가 따로 있다
const DAY_EX = { NAS: 'BAQ', NYS: 'BAY', AMS: 'BAA' }, REG_Q = new Map(), NO_DAY = new Map();
function usDayMarket() {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', hour: 'numeric', hourCycle: 'h23' }).formatToParts(new Date(Date.now()));
  const h = +f.find(x => x.type === 'hour').value, w = f.find(x => x.type === 'weekday').value;
  return h >= 20 ? ['Sun', 'Mon', 'Tue', 'Wed', 'Thu'].includes(w) : h < 4 && ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'].includes(w);
}
// 지금이 데이마켓(20:00~04:00)·프리마켓(04:00~09:30)이면 그 세션의 시작 시각과 길이(분). 정규장·애프터마켓·주말은 null
function usOffSess() {
  const now = Date.now(), f = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' }).formatToParts(new Date(now)), g = t => f.find(x => x.type === t).value;
  const m = +g('hour') * 60 + +g('minute'), min = Math.floor(now / 60000);
  if (usDayMarket()) return { sess: 'day', start: min - (m - 1200 + 1440) % 1440, len: 480 };
  if (!['Sat', 'Sun'].includes(g('weekday')) && m >= 240 && m < 570) return { sess: 'pre', start: min - (m - 240), len: 330 };
  return null;
}
// 데이·프리마켓 5분봉 (8시간이라 한 번 조회로 충분)
async function usOffBars(S, excd, sym, token, env) {
  const get = async ex => {
    const b = await kisGet('/uapi/overseas-price/v1/quotations/inquire-time-itemchartprice', 'HHDFS76950200', { AUTH: '', EXCD: ex, SYMB: sym, NMIN: '5', PINC: '1', NEXT: '', NREC: '120', FILL: '', KEYB: '' }, token, env);
    return (b.output2 || []).filter(o => o && o.kymd && o.khms && N(o.last)).map(o => ({ t: o.kymd + o.khms.slice(0, 4), c: N(o.last) })).sort((a, b) => a.t < b.t ? -1 : 1);
  };
  const abs = t => Date.UTC(+t.slice(0, 4), +t.slice(4, 6) - 1, +t.slice(6, 8), +t.slice(8, 10) - 9, +t.slice(10, 12)) / 60000;
  let all = [];
  try { all = await get(S.sess === 'day' ? DAY_EX[excd] || excd : excd); } catch (e) { if (isLimit(e) || S.sess !== 'day') throw e; }
  const rows = all.filter(p => abs(p.t) >= S.start && abs(p.t) <= S.start + S.len);
  let last = rows[rows.length - 1] || null;
  // 데이마켓 거래가 없는 종목은 애프터마켓 마지막 봉을 알려준다
  if (!last) { if (S.sess === 'day') { await sleep(80); all = await get(excd); } last = all[all.length - 1] || null; }
  return { rows, last };
}
// 애프터마켓(뉴욕 16~20시)부터 다음 프리마켓 전까지: 현재가 조회가 중간에 멈추는 일이 있어 1분봉의 마지막 가격을 쓴다
const AFT = new Map();
function usLastClose() {   // 가장 최근 평일 16:00(뉴욕)의 절대 시각(분). 정규장·프리마켓 중이면 0
  const now = Date.now(), f = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' }).formatToParts(new Date(now)), g = t => f.find(x => x.type === t).value;
  const w = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(g('weekday')), m = +g('hour') * 60 + +g('minute'), wk = w > 0 && w < 6;
  if (wk && m >= 240 && m < 960) return 0;
  let back = wk && m >= 960 ? 0 : 1;
  while ([0, 6].includes((w - back + 14) % 7)) back++;
  return Math.floor(now / 60000) - m + 960 - back * 1440;
}
async function withAfter(q, excd, sym, token, env) {
  const close = q.error || !DAY_EX[excd] ? 0 : usLastClose();
  if (!close) return q;
  const k = `${excd}:${sym}`; let c = AFT.get(k);
  if (!c || c.close !== close || Date.now() - c.at > 15000) {
    let p = 0;
    try {
      const b = await kisGet('/uapi/overseas-price/v1/quotations/inquire-time-itemchartprice', 'HHDFS76950200', { AUTH: '', EXCD: excd, SYMB: sym, NMIN: '1', PINC: '1', NEXT: '', NREC: '10', FILL: '', KEYB: '' }, token, env);
      const o = (b.output2 || []).filter(o => o && o.kymd && o.khms && N(o.last)).sort((a, z) => a.kymd + a.khms < z.kymd + z.khms ? 1 : -1)[0];
      if (o) { const t = o.kymd + o.khms, a = Date.UTC(+t.slice(0, 4), +t.slice(4, 6) - 1, +t.slice(6, 8), +t.slice(8, 10) - 9, +t.slice(10, 12)) / 60000; if (a > close && a <= close + 245) p = N(o.last); }
    } catch (e) { if (!c || c.close !== close) return isLimit(e) ? { error: '조회가 너무 많아요', code: 'EGW00201' } : q; p = c.p; }
    c = { at: Date.now(), close, p }; AFT.set(k, c);
  }
  if (!c.p || c.p === q.usd) return q;
  const diffUsd = q.base ? c.p - q.base : 0;
  return { ...q, usd: c.p, price: c.p * q.fx, diffUsd, diff: diffUsd * q.fx, rate: q.base ? diffUsd / q.base * 100 : 0, aft: 1 };
}
async function overseasNow(excd, sym, token, env) {
  const k = `${excd}:${sym}`;
  if (!DAY_EX[excd] || !usDayMarket() || (NO_DAY.get(k) || 0) > Date.now()) return withAfter(await overseas(excd, sym, token, env), excd, sym, token, env);
  // 전일 종가·환율은 본장 시세 기준 (1분 동안 기억)
  let r = REG_Q.get(k);
  if (!r || Date.now() - r.at > 60000) {
    const q = await overseas(excd, sym, token, env);
    if (q.error) return q;
    r = { at: Date.now(), q }; REG_Q.set(k, r);
  }
  const d = await overseas(DAY_EX[excd], sym, token, env);
  if (d.error && (tokErr(d) || /EGW00201|초당/.test(`${d.code} ${d.error}`))) return d;
  // 데이마켓에서 거래되지 않거나 아직 거래가 없으면 본장(애프터마켓) 시세 그대로, 3분 뒤 다시 확인
  if (d.error || !d.usd || !d.tvol) { NO_DAY.set(k, Date.now() + 180e3); return withAfter(r.q, excd, sym, token, env); }
  const { fx, base } = r.q, diffUsd = base ? d.usd - base : 0;
  return { ...r.q, price: d.usd * fx, usd: d.usd, diffUsd, diff: diffUsd * fx, rate: base ? diffUsd / base * 100 : 0, day: 1 };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- 차트 ----------
async function kisGet(path, tr, params, token, env) {
  const u = new URL(`${KIS}${path}`);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  for (let i = 0; i < 3; i++) {
    const r = await fetch(u, { headers: { 'Content-Type': 'application/json; charset=utf-8', authorization: `Bearer ${token}`, appkey: env.APP_KEY, appsecret: env.APP_SECRET, tr_id: tr, custtype: 'P' } });
    const b = await r.json().catch(() => ({}));
    if (b.rt_cd === '0') return b;
    if (tokErr(b)) BADTOK = token;
    if (!/EGW00201|초당/.test(`${b.msg_cd} ${b.msg1}`)) throw new Error(b.msg1 || `HTTP ${r.status}`);
    await sleep(200 + i * 300);
  }
  throw new Error('조회가 너무 많아요. 잠시 뒤 다시 시도해 주세요');
}
const kstNow = () => new Date(Date.now() + 9 * 3600e3);
const ymd = d => d.toISOString().slice(0, 10).replace(/-/g, '');
const N = v => Number(v) || 0;
const minusMin = hms => { let h = +hms.slice(0, 2), m = +hms.slice(2, 4) - 1; if (m < 0) { m = 59; h--; } return `${String(h).padStart(2, '0')}${String(m).padStart(2, '0')}00`; };

// 차트도 통합(UN: KRX+넥스트레이드, 08:00~20:00)을 먼저 받고, 안 되면 KRX(J, 09:00~15:30)로 받는다
const isLimit = e => /EGW00201|초당|너무 많아요/.test(String((e && e.message) || e));
const NO_NXT = new Map();   // 넥스트장에서 거래되지 않는 것으로 확인된 종목은 한동안 KRX 분봉만 조회
async function krMinutes(code, token, env) {
  // 통합(KRX+넥스트레이드) 분봉. 호출 한도에 걸린 것은 넥스트장이 없는 것이 아니므로 KRX로 바꾸지 않고 오류로 돌려준다
  let un = [];
  if (!((NO_NXT.get(code) || 0) > Date.now())) {
    try { un = await krMin(code, 'UN', token, env); } catch (e) { if (isLimit(e)) throw e; }
  }
  // 넥스트장 미거래 종목의 통합 분봉은 봉이 한두 개뿐이거나, 거래가 없는 시간이 전일 종가로 채워져 온다.
  // 그래서 봉 개수가 아니라 실제로 거래된 봉과 가격이 움직인 정도로 판단한다
  const kinds = a => new Set(a.map(p => p.c)).size, score = a => kinds(a) * 1000 + a.filter(p => p.v > 0).length;
  const outside = un.some(p => p.v > 0 && (p.t.slice(8, 12) < '0900' || p.t.slice(8, 12) > '1535'));   // KRX 장 밖의 거래 = 넥스트장
  if (outside && !(un.length >= 5 && kinds(un) <= 2)) return un;
  let kr = [];
  try { kr = await krMin(code, 'J', token, env); } catch (e) { if (isLimit(e) || !un.length) throw e; }
  if (!kr.length) return un;
  const same = un.length && un[un.length - 1].t.slice(0, 8) === kr[kr.length - 1].t.slice(0, 8);
  if (un.length && !same && outside) return un;          // 9시 전 넥스트장 거래만 있을 때
  if (same && score(un) > score(kr)) return un;
  if (same) NO_NXT.set(code, Date.now() + 1800e3);
  return kr;
}
// 한도에 걸리면 잠시 쉬었다가 다시
async function kisGetR(...a) {
  for (let i = 0; ; i++) { try { return await kisGet(...a); } catch (e) { if (!isLimit(e) || i >= 1) throw e; await sleep(600); } }
}
async function krMin(code, mkt, token, env) {
  const now = kstNow(), cap = mkt === 'UN' ? '200000' : '153000', open = mkt === 'UN' ? '080000' : '090000';
  for (let back = 0; back < 7; back++) {
    const d = new Date(now.getTime() - back * 86400e3); if (d.getUTCDay() === 0 || d.getUTCDay() === 6) continue;
    const date = ymd(d), rows = new Map();
    let hour = back === 0 ? now.toISOString().slice(11, 19).replace(/:/g, '') : cap;
    if (hour > cap) hour = cap;
    if (hour < open) continue;
    const day = () => kisGetR('/uapi/domestic-stock/v1/quotations/inquire-time-dailychartprice', 'FHKST03010230', { FID_COND_MRKT_DIV_CODE: mkt, FID_INPUT_ISCD: code, FID_INPUT_HOUR_1: hour, FID_INPUT_DATE_1: date, FID_PW_DATA_INCU_YN: 'Y', FID_FAKE_TICK_INCU_YN: '' }, token, env);
    const today = () => kisGetR('/uapi/domestic-stock/v1/quotations/inquire-time-itemchartprice', 'FHKST03010200', { FID_ETC_CLS_CODE: '', FID_COND_MRKT_DIV_CODE: mkt, FID_INPUT_ISCD: code, FID_INPUT_HOUR_1: hour, FID_PW_DATA_INCU_YN: 'Y' }, token, env);
    const cnt = b => (b.output2 || []).filter(o => o && o.stck_bsop_date === date && o.stck_cntg_hour).length, minsOf = x => +x.slice(0, 2) * 60 + +x.slice(2, 4);
    let useToday = false;
    for (let i = 0; i < (useToday ? 26 : 16); i++) {
      let b;
      if (useToday) b = await today();
      else {
        try { b = await day(); } catch (e) { if (isLimit(e) || back !== 0 || i !== 0) throw e; b = {}; }
        // 일별분봉에 오늘 봉이 없거나 너무 적으면 당일분봉도 확인해 더 많은 쪽으로
        if (back === 0 && i === 0 && cnt(b) < Math.min(20, minsOf(hour) - minsOf(open))) { const b2 = await today(); if (cnt(b2) > cnt(b)) { b = b2; useToday = true; } }
      }
      const out = (b.output2 || []).filter(o => o && o.stck_bsop_date === date && o.stck_cntg_hour);
      if (!out.length) break;
      let min = '999999';
      for (const o of out) { rows.set(o.stck_cntg_hour, { t: date + o.stck_cntg_hour.slice(0, 4), o: N(o.stck_oprc), h: N(o.stck_hgpr), l: N(o.stck_lwpr), c: N(o.stck_prpr), v: N(o.cntg_vol) }); if (o.stck_cntg_hour < min) min = o.stck_cntg_hour; }
      if (min <= open || (i >= 1 && rows.size <= i + 1 && ![...rows.values()].some(p => p.v > 0))) break;   // 거래 없는 봉만 하나씩 오면 그만
      hour = minusMin(min);
      await sleep(60);
    }
    if (rows.size) return [...rows.values()].filter(p => p.c > 0).sort((a, b) => a.t < b.t ? -1 : 1);
  }
  return [];
}

async function krPeriod(code, t, token, env) {
  try { const r = await krPer(code, t, 'UN', token, env); if (r.length) return r; } catch (e) {}
  return krPer(code, t, 'J', token, env);
}
async function krPer(code, t, mkt, token, env) {
  const pages = { D: 3, W: 2, M: 2, Y: 1 }[t];
  let end = ymd(kstNow()); const rows = new Map();
  for (let i = 0; i < pages; i++) {
    const b = await kisGet('/uapi/domestic-stock/v1/quotations/inquire-daily-itemchartprice', 'FHKST03010100', { FID_COND_MRKT_DIV_CODE: mkt, FID_INPUT_ISCD: code, FID_INPUT_DATE_1: '19800101', FID_INPUT_DATE_2: end, FID_PERIOD_DIV_CODE: t, FID_ORG_ADJ_PRC: '0' }, token, env);
    const out = (b.output2 || []).filter(o => o && o.stck_bsop_date && N(o.stck_clpr));
    if (!out.length) break;
    let min = '99999999';
    for (const o of out) { rows.set(o.stck_bsop_date, { t: o.stck_bsop_date, o: N(o.stck_oprc), h: N(o.stck_hgpr), l: N(o.stck_lwpr), c: N(o.stck_clpr), v: N(o.acml_vol), a: N(o.acml_tr_pbmn) }); if (o.stck_bsop_date < min) min = o.stck_bsop_date; }
    if (out.length < 90) break;
    const d = new Date(Date.UTC(+min.slice(0, 4), +min.slice(4, 6) - 1, +min.slice(6, 8)) - 86400e3); end = ymd(d);
    await sleep(60);
  }
  return [...rows.values()].sort((a, b) => a.t < b.t ? -1 : 1);
}

async function usMinutes(excd, sym, token, env) {
  const rows = new Map(); let next = '', keyb = '';
  for (let i = 0; i < 4; i++) {
    const b = await kisGet('/uapi/overseas-price/v1/quotations/inquire-time-itemchartprice', 'HHDFS76950200', { AUTH: '', EXCD: excd, SYMB: sym, NMIN: '1', PINC: '1', NEXT: next, NREC: '120', FILL: '', KEYB: keyb }, token, env);
    const out = (b.output2 || []).filter(o => o && o.kymd && o.khms && N(o.last));
    if (!out.length) break;
    for (const o of out) rows.set(o.kymd + o.khms, { t: o.kymd + o.khms.slice(0, 4), o: N(o.open), h: N(o.high), l: N(o.low), c: N(o.last), v: N(o.evol) });
    const lastRow = out[out.length - 1]; if (!lastRow.xymd || !lastRow.xhms || out.length < 100) break;
    next = '1'; keyb = lastRow.xymd + lastRow.xhms; await sleep(60);
  }
  return [...rows.values()].sort((a, b) => a.t < b.t ? -1 : 1);
}

async function usPeriod(excd, sym, t, token, env) {
  const gubn = { D: '0', W: '1', M: '2', Y: '2' }[t], pages = t === 'D' ? 3 : 2;
  const rows = new Map(); let bymd = '';
  for (let i = 0; i < pages; i++) {
    const b = await kisGet('/uapi/overseas-price/v1/quotations/dailyprice', 'HHDFS76240000', { AUTH: '', EXCD: excd, SYMB: sym, GUBN: gubn, BYMD: bymd, MODP: '1' }, token, env);
    const out = (b.output2 || []).filter(o => o && o.xymd && N(o.clos));
    if (!out.length) break;
    let min = '99999999';
    for (const o of out) { rows.set(o.xymd, { t: o.xymd, o: N(o.open), h: N(o.high), l: N(o.low), c: N(o.clos), v: N(o.tvol), a: N(o.tamt) }); if (o.xymd < min) min = o.xymd; }
    if (out.length < 90) break;
    const d = new Date(Date.UTC(+min.slice(0, 4), +min.slice(4, 6) - 1, +min.slice(6, 8)) - 86400e3); bymd = ymd(d);
    await sleep(60);
  }
  let pts = [...rows.values()].sort((a, b) => a.t < b.t ? -1 : 1);
  if (t === 'Y') {   // 월봉을 연봉으로 합치기
    const y = new Map();
    for (const p of pts) { const k = p.t.slice(0, 4); const q = y.get(k); if (!q) y.set(k, { ...p, t: k + '1231' }); else { q.h = Math.max(q.h, p.h); q.l = Math.min(q.l, p.l); q.c = p.c; q.v += p.v; } }
    pts = [...y.values()];
  }
  return pts;
}

async function chart(code, t, token, env, ctx) {
  const key = `https://kis-chart.cache/${encodeURIComponent(code)}/${t}`;
  const hit = await caches.default.match(key);
  if (hit) return hit.json();
  let pts, extra = {};
  if (code.startsWith('IX:')) {
    pts = await idxChart(code.slice(3).toLowerCase(), t, token, env);
  } else if (code.includes(':')) {
    const [excd, sym] = code.split(':'); let last = null, off = null;
    if (t === 'S') { off = usOffSess(); const r = off ? await usOffBars(off, excd, sym, token, env) : await usSession(excd, sym, token, env); last = r.last; pts = r.rows.map(p => ({ t: p.t, o: p.c, h: p.c, l: p.c, c: p.c })); }
    else pts = t === '1m' ? await usMinutes(excd, sym, token, env) : await usPeriod(excd, sym, t, token, env);
    await sleep(80);
    const q = await withRetry(() => overseas(excd, sym, token, env));   // 원화로 바꾸기 위한 환율
    const fx = q.fx || 0;
    // 환율을 못 받으면 달러 그대로 보내지 않고 오류로 돌려준다 (달러·원화가 섞인 차트 방지, 저장도 안 함)
    if (!fx) throw new Error('환율을 받지 못했어요. 잠시 뒤 다시 시도해 주세요');
    pts = pts.map(p => ({ ...p, o: p.o * fx, h: p.h * fx, l: p.l * fx, c: p.c * fx }));
    extra = { cur: 'USD', fx, ...(last ? { last: { t: last.t, c: last.c * fx } } : {}), ...(off ? { sess: off.sess, start: off.start * 60000, len: off.len } : {}) };
  } else {
    pts = t === '1m' ? await krMinutes(code, token, env) : await krPeriod(code, t, token, env);
  }
  const body = { ok: true, t: Date.now(), pts, ...extra };
  const ttl = t === '1m' ? 20 : t === 'S' ? 60 : t === 'D' ? 300 : 3600;
  ctx.waitUntil(caches.default.put(key, new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json', 'Cache-Control': `max-age=${ttl}` } })));
  return body;
}
// ---------- 주요지수 ----------
const IDX = [
  ['kospi', '코스피', 'kr', '0001'], ['kosdaq', '코스닥', 'kr', '1001'],
  ['nasdaq', '나스닥', 'N', 'COMP'], ['sp500', 'S&P 500', 'N', 'SPX'], ['dow', '다우존스', 'N', '.DJI'], ['sox', '필라델피아 반도체', 'N', 'SOX'],
  ['usdkrw', '원/달러', 'X', 'FX@KRW'],
];
const sgn = (v, s) => (s === '4' || s === '5') ? -Math.abs(v) : v;
async function oneIndex([key, name, kind, iscd], token, env) {
  const end = ymd(kstNow()), start = ymd(new Date(kstNow().getTime() - 45 * 86400e3));
  try {
    if (kind === 'kr') {
      const c = await kisGet('/uapi/domestic-stock/v1/quotations/inquire-index-price', 'FHPUP02100000', { FID_COND_MRKT_DIV_CODE: 'U', FID_INPUT_ISCD: iscd }, token, env);
      const o = c.output || {};
      await sleep(60);
      let spark = [], sd = [];
      try {
        const d = await kisGet('/uapi/domestic-stock/v1/quotations/inquire-daily-indexchartprice', 'FHKUP03500100', { FID_COND_MRKT_DIV_CODE: 'U', FID_INPUT_ISCD: iscd, FID_INPUT_DATE_1: start, FID_INPUT_DATE_2: end, FID_PERIOD_DIV_CODE: 'D' }, token, env);
        const rs = (d.output2 || []).filter(r => r && r.stck_bsop_date && N(r.bstp_nmix_prpr)).sort((a, b) => a.stck_bsop_date < b.stck_bsop_date ? -1 : 1);
        spark = rs.map(r => N(r.bstp_nmix_prpr)); sd = rs.map(r => r.stck_bsop_date);
      } catch (e) {}
      return { key, name, price: N(o.bstp_nmix_prpr), diff: sgn(N(o.bstp_nmix_prdy_vrss), o.prdy_vrss_sign), rate: sgn(N(o.bstp_nmix_prdy_ctrt), o.prdy_vrss_sign), spark, sd };
    }
    const b = await kisGet('/uapi/overseas-price/v1/quotations/inquire-daily-chartprice', 'FHKST03030100', { FID_COND_MRKT_DIV_CODE: kind, FID_INPUT_ISCD: iscd, FID_INPUT_DATE_1: start, FID_INPUT_DATE_2: end, FID_PERIOD_DIV_CODE: 'D' }, token, env);
    const o = b.output1 || {};
    const rs = (b.output2 || []).filter(r => r && r.stck_bsop_date && N(r.ovrs_nmix_prpr)).sort((a, b) => a.stck_bsop_date < b.stck_bsop_date ? -1 : 1);
    const spark = rs.map(r => N(r.ovrs_nmix_prpr)), sd = rs.map(r => r.stck_bsop_date);
    const price = N(o.ovrs_nmix_prpr) || spark[spark.length - 1] || 0;
    return { key, name, price, diff: sgn(N(o.ovrs_nmix_prdy_vrss), o.prdy_vrss_sign), rate: sgn(N(o.prdy_ctrt), o.prdy_vrss_sign), spark, sd };
  } catch (e) { return { key, name, error: String(e.message || e) }; }
}
const IXMAP = Object.fromEntries(IDX.map(d => [d[0], d]));
const pick = (r, suf) => { for (const k in r) if (k.endsWith(suf) && N(r[k])) return N(r[k]); return 0; };
// 국내 지수 하루치: 한 번에 102개까지만 와서, 5분봉(하루 전체)과 1분봉(최근 102분)을 합친다
async function krIdxDay(iscd, token, env) {
  const get = h => kisGet('/uapi/domestic-stock/v1/quotations/inquire-time-indexchartprice', 'FHKUP03500200', { FID_COND_MRKT_DIV_CODE: 'U', FID_ETC_CLS_CODE: '0', FID_INPUT_ISCD: iscd, FID_INPUT_HOUR_1: h, FID_PW_DATA_INCU_YN: 'Y' }, token, env);
  const conv = b => (b.output2 || []).filter(r => r && r.stck_bsop_date && r.stck_cntg_hour).map(r => ({ t: r.stck_bsop_date + String(r.stck_cntg_hour).slice(0, 4), c: pick(r, 'prpr') })).filter(p => p.c > 0);
  const one = conv(await get('60'));
  let five = [];
  try { await sleep(80); five = conv(await get('300')); } catch (e) {}
  const day = [...one, ...five].reduce((m, p) => p.t.slice(0, 8) > m ? p.t.slice(0, 8) : m, '');
  const first1 = one.filter(p => p.t.slice(0, 8) === day).reduce((m, p) => p.t < m ? p.t : m, '99999999999999');
  const m = new Map();
  for (const p of five) if (p.t.slice(0, 8) === day && p.t < first1) m.set(p.t, p);
  for (const p of one) if (p.t.slice(0, 8) === day) m.set(p.t, p);
  return [...m.values()].sort((a, b) => a.t < b.t ? -1 : 1);
}
// 미국 지수 하루치: 지수 분봉은 장 초반 102개만 와서, 같은 지수를 따르는 ETF의 5분봉 모양을 지수 값에 맞춰 쓴다
const US_PROXY = { nasdaq: ['NAS', 'QQQ'], sp500: ['AMS', 'SPY'], dow: ['AMS', 'DIA'], sox: ['NAS', 'SOXX'] };
async function usIdxProxy(key, token, env) { return (await usSession(...US_PROXY[key], token, env)).rows; }
// 미국 종목의 마지막 정규장 5분봉(rows)과, 장외를 포함한 가장 최근 봉(last)
async function usSession(excd, sym, token, env) {
  // 주간거래(한국 낮)·프리/애프터 봉은 빼고 정규장(한국 시간 22:30~06:00 사이) 봉만 쓴다
  // 정규장 = 뉴욕 09:30~16:00. 서머타임 여부에 따라 한국 시간 시작이 23:30(겨울) 또는 22:30(여름)
  const etOff = d => { try { return 17 - +new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hourCycle: 'h23' }).format(new Date(Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8), 17))); } catch (e) { return 5; } };
  const reg = t => {
    const m = +t.slice(8, 10) * 60 + +t.slice(10, 12);
    const sd = m >= 720 ? t.slice(0, 8) : ymd(new Date(Date.UTC(+t.slice(0, 4), +t.slice(4, 6) - 1, +t.slice(6, 8)) - 86400e3));
    const open = (570 + (9 + etOff(sd)) * 60) % 1440, since = (m - open + 1440) % 1440;
    return since <= 390;
  };
  const mins = t => Date.UTC(+t.slice(0, 4), +t.slice(4, 6) - 1, +t.slice(6, 8), +t.slice(8, 10), +t.slice(10, 12)) / 60000;
  // 그 봉이 속한 정규장의 시작 시각(분 단위 절대값)
  const openAbs = t => {
    const m = +t.slice(8, 10) * 60 + +t.slice(10, 12);
    const sd = m >= 720 ? t.slice(0, 8) : ymd(new Date(Date.UTC(+t.slice(0, 4), +t.slice(4, 6) - 1, +t.slice(6, 8)) - 86400e3));
    return mins(sd + '0000') + 570 + (9 + etOff(sd)) * 60;
  };
  const all = new Map(); let next = '', keyb = '';
  for (let i = 0; i < 8; i++) {
    const b = await kisGet('/uapi/overseas-price/v1/quotations/inquire-time-itemchartprice', 'HHDFS76950200', { AUTH: '', EXCD: excd, SYMB: sym, NMIN: '5', PINC: '1', NEXT: next, NREC: '120', FILL: '', KEYB: keyb }, token, env);
    const out = (b.output2 || []).filter(o => o && o.kymd && o.khms && N(o.last));
    if (!out.length) break;
    for (const o of out) all.set(o.kymd + o.khms, { t: o.kymd + o.khms.slice(0, 4), c: N(o.last) });
    const rg = [...all.values()].filter(p => reg(p.t));
    if (rg.length) {
      const last = rg.reduce((m, p) => p.t > m ? p.t : m, '');
      const ses = rg.filter(p => mins(last) - mins(p.t) <= 8 * 60);
      const oldest = out.reduce((m, o) => (o.kymd + o.khms) < m ? o.kymd + o.khms : m, '99999999999999');
      // 마지막 정규장의 시작 봉까지 받았으면 그만 (주간거래·프리장 봉이 많은 종목도 장 시작부터 나오게)
      if (mins(oldest.slice(0, 12)) <= openAbs(last) || mins(last) - mins(oldest.slice(0, 12)) > 8 * 60) break;
    }
    const lr = out[out.length - 1]; if (!lr.xymd || !lr.xhms || out.length < 100) break;
    next = '1'; keyb = lr.xymd + lr.xhms; await sleep(80);
  }
  const rg = [...all.values()].filter(p => reg(p.t));
  const newest = [...all.values()].reduce((m, p) => !m || p.t > m.t ? p : m, null);
  if (!rg.length) return { rows: [], last: newest };
  const last = rg.reduce((m, p) => p.t > m ? p.t : m, '');
  const o0 = openAbs(last);
  const rows = rg.filter(p => mins(p.t) >= o0 && mins(p.t) <= o0 + 390).sort((a, b) => a.t < b.t ? -1 : 1);
  // ETF 가격 그대로 보낸다. 지수 값에 맞추는 환산은 지수 현재값을 아는 앱에서 한다
  return { rows, last: newest };
}
// 해외 지수 분봉: 다우(.DJI)처럼 분봉 코드가 다를 수 있어 몇 가지를 차례로 시도
async function usIdxMin(kind, iscd, token, env) {
  const alt = { '.DJI': ['.DJI', 'DJI', '.DJIA'] }[iscd] || [iscd];
  let last;
  for (const c of alt) {
    try {
      const b = await kisGet('/uapi/overseas-price/v1/quotations/inquire-time-indexchartprice', 'FHKST03030200', { FID_COND_MRKT_DIV_CODE: kind, FID_INPUT_ISCD: c, FID_HOUR_CLS_CODE: '0', FID_PW_DATA_INCU_YN: 'Y' }, token, env);
      if ((b.output2 || []).length >= 5) return b;
      last = b;
    } catch (e) { last = { output2: [], err: e }; }
  }
  if (last && last.err) throw last.err;
  return last;
}
async function idxChart(key, t, token, env) {
  const d = IXMAP[key]; if (!d) throw new Error('없는 지수예요');
  const kind = d[2], iscd = d[3];
  if (t === '1m') {
    if (kind === 'N' && US_PROXY[key]) return usIdxProxy(key, token, env);
    if (kind === 'kr') return krIdxDay(iscd, token, env);
    const b = await usIdxMin(kind, iscd, token, env);
    let rows = (b.output2 || []).filter(r => r && r.stck_bsop_date && r.stck_cntg_hour).map(r => ({ t: r.stck_bsop_date + String(r.stck_cntg_hour).slice(0, 4), o: pick(r, 'oprc'), h: pick(r, 'hgpr'), l: pick(r, 'lwpr'), c: pick(r, 'prpr'), v: N(r.cntg_vol || r.acml_vol) })).filter(p => p.c > 0);
    const last = rows.reduce((m, p) => p.t.slice(0, 8) > m ? p.t.slice(0, 8) : m, '');
    rows = rows.filter(p => p.t.slice(0, 8) === last);
    const m = new Map(rows.map(p => [p.t, p]));
    return [...m.values()].sort((a, b) => a.t < b.t ? -1 : 1);
  }
  const pages = { D: 3, W: 2, M: 2, Y: 1 }[t];
  let end = ymd(kstNow()); const rows = new Map();
  for (let i = 0; i < pages; i++) {
    const b = kind === 'kr'
      ? await kisGet('/uapi/domestic-stock/v1/quotations/inquire-daily-indexchartprice', 'FHKUP03500100', { FID_COND_MRKT_DIV_CODE: 'U', FID_INPUT_ISCD: iscd, FID_INPUT_DATE_1: '19800101', FID_INPUT_DATE_2: end, FID_PERIOD_DIV_CODE: t }, token, env)
      : await kisGet('/uapi/overseas-price/v1/quotations/inquire-daily-chartprice', 'FHKST03030100', { FID_COND_MRKT_DIV_CODE: kind, FID_INPUT_ISCD: iscd, FID_INPUT_DATE_1: '19800101', FID_INPUT_DATE_2: end, FID_PERIOD_DIV_CODE: t }, token, env);
    const out = (b.output2 || []).filter(r => r && r.stck_bsop_date && pick(r, 'prpr'));
    if (!out.length) break;
    let min = '99999999';
    for (const r of out) { rows.set(r.stck_bsop_date, { t: r.stck_bsop_date, o: pick(r, 'oprc'), h: pick(r, 'hgpr'), l: pick(r, 'lwpr'), c: pick(r, 'prpr'), v: N(r.acml_vol) }); if (r.stck_bsop_date < min) min = r.stck_bsop_date; }
    if (out.length < 40) break;
    end = ymd(new Date(Date.UTC(+min.slice(0, 4), +min.slice(4, 6) - 1, +min.slice(6, 8)) - 86400e3));
    await sleep(60);
  }
  return [...rows.values()].sort((a, b) => a.t < b.t ? -1 : 1);
}
// ---------- 매매동향 (코스피·코스닥 시장 전체, 단위: 억원) ----------
const FLOWM = { kospi: { iscd: '0001', mk: 'KSP', now: [['KSP', '0001'], ['0001', '0001'], ['999', 'S001']] }, kosdaq: { iscd: '1001', mk: 'KSQ', now: [['KSQ', '1001'], ['1001', '1001'], ['999', 'Q001'], ['999', 'K001']] } };
const fpick = (r, who) => { for (const k of [`${who}_ntby_tr_pbmn`]) if (r[k] != null && r[k] !== '') return N(r[k]) / 100; for (const k in r) if (k.startsWith(who) && k.includes('ntby') && k.includes('pbmn')) return N(r[k]) / 100; return null; };
async function flowDaily(m, token, env) {
  const c = FLOWM[m], d = ymd(kstNow());
  const b = await kisGet('/uapi/domestic-stock/v1/quotations/inquire-investor-daily-by-market', 'FHPTJ04040000', { FID_COND_MRKT_DIV_CODE: 'U', FID_INPUT_ISCD: c.iscd, FID_INPUT_DATE_1: d, FID_INPUT_ISCD_1: c.mk, FID_INPUT_DATE_2: d, FID_INPUT_ISCD_2: c.iscd }, token, env);
  const out = Array.isArray(b.output) ? b.output : Array.isArray(b.output1) ? b.output1 : Array.isArray(b.output2) ? b.output2 : [];
  return out.filter(r => r && r.stck_bsop_date && fpick(r, 'frgn') != null).map(r => ({ d: r.stck_bsop_date, f: fpick(r, 'frgn'), o: fpick(r, 'orgn'), p: fpick(r, 'prsn') })).sort((a, b) => a.d < b.d ? -1 : 1).slice(-400);
}
async function flowNow(m, token, env) {
  let lastErr = '';
  for (const [a, b2] of FLOWM[m].now) {
    try {
      const b = await kisGet('/uapi/domestic-stock/v1/quotations/inquire-investor-time-by-market', 'FHPTJ04030000', { FID_INPUT_ISCD: a, FID_INPUT_ISCD_2: b2 }, token, env);
      const raw = b.output != null ? b.output : b.output1;
      const rows = Array.isArray(raw) ? raw.filter(Boolean) : raw ? [raw] : [];
      // 시간대별 여러 줄이 오면 가장 최근 시각 줄을 쓴다
      const tk = r => { for (const k in r) if (/hour|time|_hms|cntg_hour/.test(k) && r[k]) return String(r[k]); return ''; };
      const o = rows.reduce((m, r) => (!m || tk(r) > tk(m)) ? r : m, null) || {};
      const f = fpick(o, 'frgn'), g = fpick(o, 'orgn'), p = fpick(o, 'prsn');
      if (f != null && (f || g || p)) { const raw = {}; for (const k in o) if (/ntby_tr_pbmn$/.test(k)) raw[k.replace('_ntby_tr_pbmn', '')] = Math.round(N(o[k]) / 100); return { t: Date.now(), f, o: g, p, raw, src: `${a}/${b2} · ${rows.length}줄${tk(o) ? ' · ' + tk(o) : ''}` }; }
    } catch (e) { lastErr = String(e.message || e); }
    await sleep(60);
  }
  if (lastErr) throw new Error(lastErr);
  return null;
}
async function flow(m, token, env, ctx) {
  const key = `https://kis-flow.cache/v1/${m}`;
  const hit = await caches.default.match(key);
  if (hit) return hit.json();
  let daily = [], now = null, err = '';
  try { daily = await flowDaily(m, token, env); } catch (e) { err = '일별: ' + String(e.message || e); }
  await sleep(60);
  try { now = await flowNow(m, token, env); } catch (e) { err += (err ? ' / ' : '') + '장중: ' + String(e.message || e); }
  let samples = [];
  try { const d = await box(env, 'flow:' + m); if (d && d.d === ymd(kstNow())) samples = d.a; } catch (e) {}
  const body = { ok: true, t: Date.now(), daily, now, samples, err };
  ctx.waitUntil(caches.default.put(key, new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=30' } })));
  return body;
}
// 서버 안에서만 쓰는 작은 저장칸 (기기 연동과 같은 Durable Object. 이름이 달라서 /sync 주소로는 읽을 수 없다)
async function box(env, name, val) {
  if (!env.SYNC) return null;
  const st = env.SYNC.get(env.SYNC.idFromName('box:' + name));
  if (val !== undefined) { await st.fetch('https://do/box', { method: 'PUT', body: JSON.stringify(val) }); return val; }
  return (await st.fetch('https://do/box', { method: 'PATCH' })).json();
}
// 평일 장중 1분마다 매매동향 누적값을 기록해 하루 흐름을 보여 준다
async function sampleFlow(env, ctx) {
  if (!env.SYNC || !env.APP_KEY) return;
  const k = kstNow(), hm = k.toISOString().slice(11, 16), wd = k.getUTCDay(), d = ymd(k);
  if (wd === 0 || wd === 6 || hm < '09:01' || hm > '15:45') return;
  const token = await getToken(env, ctx);
  let hol = await box(env, 'holiday');
  if (!hol || hol.d !== d) {   // 휴장일은 하루 한 번만 확인
    let open = true;
    try { const b = await kisGet('/uapi/domestic-stock/v1/quotations/chk-holiday', 'CTCA0903R', { BASS_DT: d, CTX_AREA_NK: '', CTX_AREA_FK: '' }, token, env); const o = (b.output || []).find(o => o && o.bass_dt === d); if (o) open = o.opnd_yn === 'Y'; } catch (e) {}
    hol = await box(env, 'holiday', { d, open });
  }
  if (!hol.open) return;
  for (const m of ['kospi', 'kosdaq']) {
    try {
      const n = await flowNow(m, token, env); if (!n) continue;
      const p = { t: n.t, f: n.f, o: n.o, p: n.p }, id = x => x ? [x.f, x.o, x.p].join() : '';
      let doc = await box(env, 'flow:' + m);
      if (!doc || doc.d !== d) doc = { d, a: [], prev: doc && doc.a.length ? doc.a[doc.a.length - 1] : null };
      if (!doc.a.length && id(p) === id(doc.prev)) continue;   // 아직 어제 값이 나오는 경우
      doc.a.push(p); await box(env, 'flow:' + m, doc);
    } catch (e) {}
    await sleep(100);
  }
}
async function indices(token, env, ctx) {
  const key = 'https://kis-index.cache/v1';
  const hit = await caches.default.match(key);
  if (hit) return hit.json();
  const items = [];
  for (const [i, d] of IDX.entries()) { if (i) await sleep(120); let it = await oneIndex(d, token, env); for (let r = 0; r < 2 && it.error && /EGW00201|초당|너무 많/.test(it.error); r++) { await sleep(400 + r * 400); it = await oneIndex(d, token, env); } items.push(it); }
  const body = { ok: true, t: Date.now(), items };
  ctx.waitUntil(caches.default.put(key, new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=30' } })));
  return body;
}
// 초당 호출 제한(EGW00201)에 걸리면 잠깐 쉬었다가 두 번까지 다시 시도
async function withRetry(fn) {
  let r = await fn();
  for (let i = 0; i < 2 && r.error && /EGW00201|초당/.test(`${r.code} ${r.error}`); i++) {
    await sleep(200 + i * 300);
    r = await fn();
  }
  return r;
}

// 기기 연동 저장소 (연동 ID마다 하나). 암호문(blob)과 버전 번호만 저장한다
export class SyncStore {
  constructor(state) { this.state = state; }
  async fetch(req) {
    const J = (o, st = 200) => new Response(JSON.stringify(o), { status: st, headers: { 'Content-Type': 'application/json' } });
    if (req.method === 'PATCH') return J((await this.state.storage.get('box')) || null);
    if (req.method === 'PUT') { await this.state.storage.put('box', await req.json()); return J({ ok: true }); }
    const cur = (await this.state.storage.get('doc')) || { ver: 0, blob: '', at: 0 };
    if (req.method === 'GET') return J({ ok: true, ver: cur.ver, blob: cur.blob, at: cur.at });
    let b; try { b = await req.json(); } catch (e) { return J({ ok: false, error: '잘못된 요청' }, 400); }
    if (typeof b.blob !== 'string' || b.blob.length > 1500000) return J({ ok: false, error: '데이터가 너무 크거나 형식이 달라요' }, 400);
    // 다른 기기가 먼저 올렸으면 거절하고 최신본을 돌려준다 (앱이 합친 뒤 다시 올림)
    if (b.base !== cur.ver) return J({ ok: false, conflict: true, ver: cur.ver, blob: cur.blob, at: cur.at }, 409);
    const doc = { ver: cur.ver + 1, blob: b.blob, at: Date.now() };
    await this.state.storage.put('doc', doc);
    return J({ ok: true, ver: doc.ver, at: doc.at });
  }
}

export default {
  async scheduled(ev, env, ctx) { ctx.waitUntil(sampleFlow(env, ctx)); },
  async fetch(req, env, ctx) {
    const origin = req.headers.get('Origin') || '';
    const h = cors(origin, env);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: h });
    const url = new URL(req.url);
    // POST는 기기 연동(/sync) 저장에만 허용. 한투 쪽으로는 여전히 조회만 한다
    if (req.method !== 'GET' && !(req.method === 'POST' && url.pathname === '/sync')) return json({ ok: false, error: '허용되지 않은 요청' }, 405, h);

    const code = req.headers.get('X-Access-Code') || '';
    if (!env.ACCESS_CODE || code !== env.ACCESS_CODE) return json({ ok: false, error: '접속 코드가 맞지 않아요' }, 401, h);

    // 기기 연동: 앱이 연동 비밀번호로 암호화한 데이터만 보관한다 (서버는 내용을 볼 수 없음)
    if (url.pathname === '/sync') {
      const id = url.searchParams.get('id') || '';
      if (!/^[0-9a-f]{64}$/.test(id)) return json({ ok: false, error: '연동 ID가 올바르지 않아요' }, 400, h);
      if (!env.SYNC) return json({ ok: false, error: '서버에 연동 저장소가 설정되지 않았어요' }, 500, h);
      try {
        const stub = env.SYNC.get(env.SYNC.idFromName(id));
        const r = await stub.fetch('https://sync/doc', { method: req.method, headers: { 'Content-Type': 'application/json' }, body: req.method === 'POST' ? await req.text() : undefined });
        return new Response(r.body, { status: r.status, headers: { ...h, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
      } catch (e) { return json({ ok: false, error: '연동 저장소 오류: ' + String(e.message || e) }, 502, h); }
    }
    if (!env.APP_KEY || !env.APP_SECRET) return json({ ok: false, error: '서버에 앱키·앱시크릿이 설정되지 않았어요' }, 500, h);

    if (url.pathname === '/ping') return json({ ok: true, t: Date.now() }, 200, h);
    if (url.pathname === '/master') {
      const m = url.searchParams.get('m');
      if (!MASTER[m]) return json({ ok: false, error: '시장 구분이 잘못됐어요' }, 400, h);
      const key = `https://kis-master.cache/${m}`;
      let r = await caches.default.match(key);
      if (!r) {
        const src = await fetch(MASTER[m]);
        if (!src.ok) return json({ ok: false, error: `종목정보파일을 받지 못했어요 (${src.status})` }, 502, h);
        const buf = await src.arrayBuffer();
        r = new Response(buf, { headers: { 'Content-Type': 'application/zip', 'Cache-Control': 'max-age=43200' } });
        ctx.waitUntil(caches.default.put(key, r.clone()));
      }
      return new Response(r.body, { status: 200, headers: { 'Content-Type': 'application/zip', 'Cache-Control': 'no-store', ...h } });
    }
    if (url.pathname === '/holiday') {   // 국내 휴장일 (조회 전용)
      try {
        const key = 'https://kis-holiday.cache/' + ymd(kstNow());
        const hit = await caches.default.match(key); if (hit) return json(await hit.json(), 200, h);
        const b = await kisGet('/uapi/domestic-stock/v1/quotations/chk-holiday', 'CTCA0903R', { BASS_DT: ymd(kstNow()), CTX_AREA_NK: '', CTX_AREA_FK: '' }, await getToken(env, ctx), env);
        const days = {}; for (const o of (b.output || [])) if (o && o.bass_dt) days[o.bass_dt] = o.opnd_yn === 'Y';
        const body = { ok: true, days };
        ctx.waitUntil(caches.default.put(key, new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=43200' } })));
        return json(body, 200, h);
      } catch (e) { return json({ ok: false, error: '휴장일: ' + String(e.message || e) }, 502, h); }
    }
    if (url.pathname === '/chart') {
      const c = (url.searchParams.get('code') || '').trim().toUpperCase(), t = url.searchParams.get('t') || 'D';
      if (!(/^[0-9A-Z]{6}$/.test(c) || /^(NAS|NYS|AMS):[A-Z0-9.\-]{1,12}$/.test(c) || /^IX:[A-Z0-9]{2,12}$/.test(c))) return json({ ok: false, error: '종목코드가 잘못됐어요' }, 400, h);
      if (!(['1m', 'D', 'W', 'M', 'Y'].includes(t) || (t === 'S' && /^(NAS|NYS|AMS):/.test(c)))) return json({ ok: false, error: '차트 종류가 잘못됐어요' }, 400, h);
      try { return json(await chart(c, t, await getToken(env, ctx), env, ctx), 200, h); }
      catch (e) { return json({ ok: false, error: '차트: ' + String(e.message || e) }, 502, h); }
    }
    if (url.pathname === '/flow') {
      const m = url.searchParams.get('m');
      if (!FLOWM[m]) return json({ ok: false, error: '시장 구분이 잘못됐어요' }, 400, h);
      try { return json(await flow(m, await getToken(env, ctx), env, ctx), 200, h); }
      catch (e) { return json({ ok: false, error: '매매동향: ' + String(e.message || e) }, 502, h); }
    }
    if (url.pathname === '/index' && url.searchParams.get('k')) {   // 지수 하나만 (원/달러 5초 갱신용, 4초 저장)
      const d = IXMAP[url.searchParams.get('k')];
      if (!d) return json({ ok: false, error: '없는 지수예요' }, 400, h);
      try {
        const key = 'https://kis-index1.cache/' + d[0], hit = await caches.default.match(key);
        if (hit) return json(await hit.json(), 200, h);
        const body = { ok: true, t: Date.now(), item: await oneIndex(d, await getToken(env, ctx), env) };
        ctx.waitUntil(caches.default.put(key, new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=4' } })));
        return json(body, 200, h);
      } catch (e) { return json({ ok: false, error: '지수: ' + String(e.message || e) }, 502, h); }
    }
    if (url.pathname === '/index') {
      try { return json(await indices(await getToken(env, ctx), env, ctx), 200, h); }
      catch (e) { return json({ ok: false, error: '지수: ' + String(e.message || e) }, 502, h); }
    }
    if (url.pathname !== '/price') return json({ ok: false, error: '없는 주소' }, 404, h);

    const codes = [...new Set((url.searchParams.get('codes') || '').split(',').map(s => s.trim().toUpperCase()))]
      .filter(s => /^[0-9A-Z]{6}$/.test(s) || /^(NAS|NYS|AMS):[A-Z0-9.\-]{1,12}$/.test(s)).slice(0, 20);
    if (!codes.length) return json({ ok: false, error: '종목코드가 없어요' }, 400, h);

    try {
      const t0 = Date.now();
      let token = await getToken(env, ctx);
      const tk = Date.now() - t0;
      const items = {}, one = c => withRetry(() => c.includes(':') ? overseasNow(...c.split(':'), token, env) : price(c, token, env));
      // 동시에 조회하되 시작 시각을 100ms씩 어긋나게 해서 초당 호출 제한을 넘지 않게 한다
      await Promise.all(codes.map(async (c, i) => {
        if (i) await sleep(i * 100);
        items[c] = await one(c);
      }));
      // 토큰이 무효가 됐으면 새 토큰으로 바로 다시 조회한다
      if (codes.some(c => tokErr(items[c]))) {
        const nt = await getToken(env, ctx);
        if (nt !== token) { token = nt; for (const c of codes) if (tokErr(items[c])) items[c] = await one(c); }
      }
      return json({ ok: true, t: Date.now(), items, ms: Date.now() - t0, tk, colo: (req.cf && req.cf.colo) || '' }, 200, h);
    } catch (e) {
      return json({ ok: false, error: String(e.message || e) }, 502, h);
    }
  },
};
