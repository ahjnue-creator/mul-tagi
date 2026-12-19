// 물타기 계산기 시세 중계 서버 (Cloudflare Worker)
// - 한국투자증권 Open API의 "주식 현재가 시세" 조회만 중계합니다. 주문·잔고 기능은 없습니다.
// - 설정(Settings → Variables and Secrets)에 아래 3개를 Secret으로 넣어 주세요.
//     APP_KEY      : 한국투자증권 실전투자 앱키
//     APP_SECRET   : 한국투자증권 실전투자 앱시크릿
//     ACCESS_CODE  : 계산기에서 넣을 접속 코드 (직접 정한 아무 문자열)
// - 미국 주식은 'NAS:SOXL'처럼 거래소코드:티커로 조회합니다 (NAS 나스닥, NYS 뉴욕, AMS 아멕스).
// - /master?m=kospi|kosdaq|nas|nys|ams : 한국투자증권 종목정보파일(zip)을 그대로 전달합니다 (12시간 캐시).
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
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'X-Access-Code',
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

async function getToken(env, ctx) {
  const cache = caches.default;
  const hit = await cache.match(TOKEN_KEY);
  if (hit) {
    const t = await hit.json();
    if (t.exp > Date.now() + 60_000) return t.token;
  }
  const r = await fetch(`${KIS}/oauth2/tokenP`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ grant_type: 'client_credentials', appkey: env.APP_KEY, appsecret: env.APP_SECRET }),
  });
  const b = await r.json().catch(() => ({}));
  if (!b.access_token) throw new Error('토큰 발급 실패: ' + (b.error_description || b.msg1 || r.status));
  const ttl = Math.max(600, (Number(b.expires_in) || 86400) - 600);
  const t = { token: b.access_token, exp: Date.now() + ttl * 1000 };
  ctx.waitUntil(cache.put(TOKEN_KEY, new Response(JSON.stringify(t), { headers: { 'Cache-Control': `max-age=${ttl}` } })));
  return t.token;
}

async function price(code, token, env) {
  const u = new URL(`${KIS}/uapi/domestic-stock/v1/quotations/inquire-price`);
  u.searchParams.set('FID_COND_MRKT_DIV_CODE', 'J');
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
  if (b.rt_cd !== '0' || !b.output) return { error: b.msg1 || `HTTP ${r.status}`, code: b.msg_cd || '' };
  const o = b.output, n = k => Number(o[k]) || 0;
  const last = n('last'), base = n('base'), fx = n('t_rate') || n('p_rate');
  if (!last) return { error: '시세가 없어요' };
  const diffUsd = base ? last - base : 0, rate = base ? diffUsd / base * 100 : 0;
  const krw = n('t_xprc') || last * fx;
  return { cur: 'USD', price: krw, diff: diffUsd * fx, rate, usd: last, diffUsd, fx, base };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
// 초당 호출 제한(EGW00201)에 걸리면 잠깐 쉬었다가 두 번까지 다시 시도
async function withRetry(fn) {
  let r = await fn();
  for (let i = 0; i < 2 && r.error && /EGW00201|초당/.test(`${r.code} ${r.error}`); i++) {
    await sleep(300 + i * 300);
    r = await fn();
  }
  return r;
}

export default {
  async fetch(req, env, ctx) {
    const origin = req.headers.get('Origin') || '';
    const h = cors(origin, env);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: h });
    if (req.method !== 'GET') return json({ ok: false, error: '허용되지 않은 요청' }, 405, h);

    const url = new URL(req.url);
    const code = req.headers.get('X-Access-Code') || '';
    if (!env.ACCESS_CODE || code !== env.ACCESS_CODE) return json({ ok: false, error: '접속 코드가 맞지 않아요' }, 401, h);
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
    if (url.pathname !== '/price') return json({ ok: false, error: '없는 주소' }, 404, h);

    const codes = [...new Set((url.searchParams.get('codes') || '').split(',').map(s => s.trim().toUpperCase()))]
      .filter(s => /^[0-9A-Z]{6}$/.test(s) || /^(NAS|NYS|AMS):[A-Z0-9.\-]{1,12}$/.test(s)).slice(0, 20);
    if (!codes.length) return json({ ok: false, error: '종목코드가 없어요' }, 400, h);

    try {
      const token = await getToken(env, ctx);
      const items = {};
      for (const [i, c] of codes.entries()) {   // 초당 호출 제한을 피하려고 하나씩 차례로, 간격을 두고 조회
        if (i) await sleep(60);
        items[c] = await withRetry(() => c.includes(':') ? overseas(...c.split(':'), token, env) : price(c, token, env));
      }
      return json({ ok: true, t: Date.now(), items }, 200, h);
    } catch (e) {
      return json({ ok: false, error: String(e.message || e) }, 502, h);
    }
  },
};
