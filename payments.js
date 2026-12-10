// 결제 보고 · 검토 · 통장 대조
//
// 저장 위치: DATA_DIR/payments/
//   items.json   직원 결제 보고 + 법인카드 이용내역 (src: 'report' | 'card')
//   marks.json   통장 대조 표시 (통장관리 거래 id → 고정 지출·카드대금·보고 연결 등)
//   config.json  자동 검사 기준 (한도·식대·심야 시각·의심 업종)
//   log.json     처리 기록 (최근 3000건)
//   att/         증빙 파일 (사진·PDF)
//  - 모든 저장은 tmp → rename 으로 원자적으로 하고, 직전 파일을 .prev 로 1세대 보관합니다.
//  - 파일을 읽지 못하면 빈 데이터로 덮어쓰지 않도록 쓰기를 막습니다.
//
// 권한 (서버에서 검사)
//  - 로그인한 모든 직원: 자기 결제 보고 올리기·보기·소명, 자기 증빙 첨부
//  - 대표 또는 'payments' 권한: 전체 보고 검토, 카드내역 넣기, 상태 변경, 통장 대조 표시
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PAYS = ['법인카드', '계좌이체', '개인카드', '현금', '기타'];
const STATUSES = ['미확인', '소명요청', '확인완료', '반려'];
const TAGS = ['', 'fixed', 'card', 'transfer', 'sus', 'ok'];
const DEF_CFG = { lim: 500000, meal: 30000, night: 22, kw: '유흥,주점,단란,노래,룸,가라오케,호프,상품권,골프,백화점,면세,쿠팡,마트,카지노,안마,모텔' };
const ATT_TYPES = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif', 'image/heic': '.heic', 'application/pdf': '.pdf' };
const MAX_ATT = 15 * 1024 * 1024;
const ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const s = (v, max) => String(v ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
const int = (v) => { const x = Number(String(v ?? '').replace(/[^\d.-]/g, '')); return Number.isFinite(x) ? Math.round(x) : 0; };
const newId = () => Date.now().toString(36) + crypto.randomBytes(5).toString('hex');
const okId = (v) => ID_RE.test(String(v || ''));

function cleanItem(o, base) {
  if (!o || typeof o !== 'object') return null;
  const date = s(o.date, 10);
  if (!DATE_RE.test(date) || Number.isNaN(Date.parse(date))) return null;
  const amount = Math.abs(int(o.amount));
  if (!amount) return null;
  const time = s(o.time, 5);
  const src = o.src === 'card' ? 'card' : 'report';
  return {
    ...base,
    src, date, time: /^\d{2}:\d{2}$/.test(time) ? time : '',
    emp: s(o.emp, 40), merchant: s(o.merchant, 100) || '(사용처 없음)', cat: s(o.cat, 30), amount,
    pay: src === 'card' ? '법인카드' : (PAYS.includes(o.pay) ? o.pay : '법인카드'),
    payee: s(o.payee, 120), incomeId: s(o.incomeId, 40), people: Math.min(999, Math.max(0, int(o.people))), memo: s(o.memo, 300),
    receipt: src === 'card' ? true : !!o.receipt,
  };
}
function cleanCfg(c) {
  c = c || {};
  const n = (v, d, lo, hi) => { const x = int(v); return x >= lo && x <= hi ? x : d; };
  return { lim: n(c.lim, DEF_CFG.lim, 1000, 1e10), meal: n(c.meal, DEF_CFG.meal, 1000, 1e8), night: n(c.night, DEF_CFG.night, 0, 23), kw: s(c.kw ?? DEF_CFG.kw, 1000) };
}

function create({ dataRoot, ctx }) {
  const dir = path.join(dataRoot, 'payments');
  const attDir = path.join(dir, 'att');
  fs.mkdirSync(attDir, { recursive: true });
  const F = { items: path.join(dir, 'items.json'), marks: path.join(dir, 'marks.json'), cfg: path.join(dir, 'config.json'), log: path.join(dir, 'log.json') };
  let readOnly = false;
  function readJson(file, fallback) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
      if (fs.existsSync(file)) { readOnly = true; console.error('[결제보고] 파일을 읽지 못해 저장을 중지합니다:', path.basename(file), e.message); }
      return fallback;
    }
  }
  function writeJson(file, value) {
    if (readOnly) throw new Error('결제 보고 자료 파일을 읽지 못해 저장을 막았습니다. 서버 기록을 확인하세요.');
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(value), { encoding: 'utf8', mode: 0o600 });
    if (fs.existsSync(file)) { try { fs.copyFileSync(file, file + '.prev'); } catch {} }
    fs.renameSync(tmp, file);
  }
  let items = readJson(F.items, []); if (!Array.isArray(items)) items = [];
  let marks = readJson(F.marks, {}); if (!marks || typeof marks !== 'object') marks = {};
  let cfg = cleanCfg(readJson(F.cfg, null));
  let logs = readJson(F.log, []); if (!Array.isArray(logs)) logs = [];

  const saveItems = () => writeJson(F.items, items);
  function log(by, act, detail) {
    logs.unshift({ at: new Date().toISOString(), by, act, detail: s(detail, 300) });
    logs = logs.slice(0, 3000);
    try { writeJson(F.log, logs); } catch (e) { console.error('[결제보고] 기록 저장 실패', e.message); }
  }
  const desc = (r) => `${r.emp || '-'} · ${r.merchant} · ${r.amount.toLocaleString('ko-KR')}원`;
  const find = (id) => items.find((x) => x.id === id);

  // 직원에게 보여 줄 모양 (관리자 메모는 소명요청·반려일 때만)
  const mine = (r) => ({ id: r.id, date: r.date, time: r.time, emp: r.emp, merchant: r.merchant, cat: r.cat, amount: r.amount, pay: r.pay, payee: r.payee, people: r.people, memo: r.memo, receipt: r.receipt, att: r.att || [], status: r.status, note: r.status === '소명요청' || r.status === '반려' ? r.note : '', reply: r.reply || '', createdAt: r.createdAt });

  // ---------- 권한 ----------
  const isReviewer = (session) => !!session && ctx.hasPaymentsReview(session);
  function body(req, res, limit, fn) {
    if (!ctx.requireSameOrigin(req, res)) return;
    ctx.readBody(req, limit, (raw, tooLarge) => {
      if (tooLarge) return ctx.sendJson(res, 413, { ok: false, error: '보낸 자료가 너무 큽니다.' });
      let d; try { d = JSON.parse(raw || '{}'); } catch { return ctx.sendJson(res, 400, { ok: false, error: 'JSON 형식이 올바르지 않습니다.' }); }
      try { fn(d || {}); } catch (e) { console.error('[결제보고]', e.message); ctx.sendJson(res, 500, { ok: false, error: e.message || '저장에 실패했습니다.' }); }
    });
  }
  const deny = (res, msg) => ctx.sendJson(res, 403, { ok: false, error: msg || '결제 검토 권한이 없습니다.' });

  function removeAtt(list) { for (const a of list || []) { if (okId(a.id)) fs.rm(path.join(attDir, a.id), { force: true }, () => {}); } }

  // ---------- 증빙 올리기 (본문이 파일 그대로) ----------
  function uploadAtt(req, res, url, session) {
    if (!ctx.requireSameOrigin(req, res)) return;
    const r = find(String(url.searchParams.get('id') || ''));
    if (!r) return ctx.sendJson(res, 404, { ok: false, error: '보고를 찾을 수 없습니다.' });
    const reviewer = isReviewer(session);
    if (!reviewer && r.by !== session.username) return deny(res, '자기 보고에만 증빙을 붙일 수 있습니다.');
    if (!reviewer && !['미확인', '소명요청'].includes(r.status)) return deny(res, '이미 처리된 보고에는 증빙을 붙일 수 없습니다.');
    const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (!ATT_TYPES[type]) return ctx.sendJson(res, 415, { ok: false, error: '사진(jpg·png·webp·heic)이나 PDF만 올릴 수 있습니다.' });
    if ((r.att || []).length >= 10) return ctx.sendJson(res, 400, { ok: false, error: '증빙은 한 건에 10개까지 붙일 수 있습니다.' });
    const aid = newId(); const dest = path.join(attDir, aid);
    const out = fs.createWriteStream(dest, { flags: 'wx', mode: 0o600 }); let size = 0, failed = false;
    const fail = (code, error) => { if (failed) return; failed = true; out.destroy(); fs.rm(dest, { force: true }, () => {}); if (!res.headersSent) ctx.sendJson(res, code, { ok: false, error }); };
    req.on('data', (c) => { size += c.length; if (size > MAX_ATT) { fail(413, '증빙 파일은 15MB 이하만 올릴 수 있습니다.'); req.unpipe(out); req.resume(); } });
    req.on('aborted', () => fail(400, '올리기가 중단되었습니다.'));
    out.on('error', () => fail(500, '파일 저장에 실패했습니다.'));
    out.on('finish', () => {
      if (failed) return;
      if (!size) { fs.rm(dest, { force: true }, () => {}); return ctx.sendJson(res, 400, { ok: false, error: '빈 파일입니다.' }); }
      const cur = find(r.id); if (!cur) { fs.rm(dest, { force: true }, () => {}); return ctx.sendJson(res, 404, { ok: false, error: '보고가 삭제되었습니다.' }); }
      const a = { id: aid, name: s(decodeURIComponent(url.searchParams.get('name') || '증빙'), 120) || '증빙', type, size };
      cur.att = (cur.att || []).concat([a]); cur.updatedAt = new Date().toISOString();
      try { saveItems(); } catch (e) { fs.rm(dest, { force: true }, () => {}); return ctx.sendJson(res, 500, { ok: false, error: e.message }); }
      log(session.username, '증빙 첨부', desc(cur) + ' · ' + a.name);
      ctx.sendJson(res, 201, { ok: true, att: a });
    });
    req.pipe(out);
  }
  function downloadAtt(res, url, session) {
    const r = find(String(url.searchParams.get('id') || ''));
    const a = r && (r.att || []).find((x) => x.id === url.searchParams.get('aid'));
    if (!r || !a || !okId(a.id)) return ctx.sendJson(res, 404, { ok: false, error: '증빙을 찾을 수 없습니다.' });
    if (!isReviewer(session) && r.by !== session.username) return deny(res);
    const file = path.join(attDir, a.id);
    if (!fs.existsSync(file)) return ctx.sendJson(res, 404, { ok: false, error: '증빙 파일이 없습니다.' });
    res.writeHead(200, { 'Content-Type': ATT_TYPES[a.type] ? a.type : 'application/octet-stream', 'Content-Length': fs.statSync(file).size, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(a.name)}` });
    fs.createReadStream(file).pipe(res);
  }

  // ---------- 요청 처리 ----------
  function handle(req, res, url) {
    const session = ctx.getSessionInfo(req);
    if (!session) return ctx.sendJson(res, 401, { ok: false, error: 'login_required' });
    const p = url.pathname.slice('/api/payments'.length) || '/';
    const reviewer = isReviewer(session);

    if (p === '/me' && req.method === 'GET') {
      return ctx.sendJson(res, 200, { ok: true, username: session.username, role: session.role, isAdmin: session.role === 'admin', reviewer, canBank: reviewer && ctx.hasBankAccess(session), items: items.filter((r) => r.src === 'report' && r.by === session.username).map(mine), readOnly });
    }
    if (p === '/att' && req.method === 'POST') return uploadAtt(req, res, url, session);
    if (p === '/att' && req.method === 'GET') return downloadAtt(res, url, session);

    // 직원: 보고 올리기
    if (p === '/submit' && req.method === 'POST') return body(req, res, 20000, (d) => {
      const now = new Date().toISOString();
      const r = cleanItem({ ...d, src: 'report' }, { id: newId(), by: session.username, status: '미확인', note: '', reply: '', att: [], createdAt: now, updatedAt: now });
      if (!r) return ctx.sendJson(res, 400, { ok: false, error: '날짜와 금액을 확인해 주세요.' });
      if (!r.emp) r.emp = session.username;
      const recent = items.filter((x) => x.by === session.username && Date.now() - Date.parse(x.createdAt) < 60000).length;
      if (recent >= 30) return ctx.sendJson(res, 429, { ok: false, error: '너무 많이 올리고 있습니다. 잠시 뒤에 다시 해 주세요.' });
      items.push(r); saveItems(); log(session.username, '보고 접수', desc(r));
      return ctx.sendJson(res, 201, { ok: true, item: mine(r) });
    });
    // 직원: 자기 보고 고치기·소명 (처리 전 또는 소명요청 상태일 때만)
    if (p === '/mine' && req.method === 'POST') return body(req, res, 20000, (d) => {
      const r = find(String(d.id || ''));
      if (!r || r.by !== session.username || r.src !== 'report') return ctx.sendJson(res, 404, { ok: false, error: '보고를 찾을 수 없습니다.' });
      if (!['미확인', '소명요청'].includes(r.status)) return deny(res, '이미 승인되었거나 반려된 보고는 고칠 수 없습니다.');
      if (d.remove) { if (r.status !== '미확인') return deny(res, '소명 요청을 받은 보고는 지울 수 없습니다.'); items = items.filter((x) => x !== r); removeAtt(r.att); saveItems(); log(session.username, '보고 취소', desc(r)); return ctx.sendJson(res, 200, { ok: true, removed: true }); }
      const next = cleanItem({ ...r, ...d, src: 'report' }, { id: r.id, by: r.by, status: r.status, note: r.note, att: r.att, createdAt: r.createdAt, updatedAt: new Date().toISOString(), reply: s(d.reply ?? r.reply, 500) });
      if (!next) return ctx.sendJson(res, 400, { ok: false, error: '날짜와 금액을 확인해 주세요.' });
      if (r.status === '소명요청' && next.reply) next.status = '미확인'; // 소명하면 다시 검토 대기로
      Object.assign(r, next); saveItems(); log(session.username, r.status === '미확인' && next.reply ? '소명 제출' : '보고 수정', desc(r));
      return ctx.sendJson(res, 200, { ok: true, item: mine(r) });
    });

    // ---------- 이하 검토자 전용 ----------
    if (!reviewer) return deny(res);

    if (p === '/cashflow' && req.method === 'GET') {
      if (session.role !== 'admin') return deny(res, '수입·순수익 자료는 대표자만 볼 수 있습니다.');
      const source = typeof ctx.getCashflow === 'function' ? ctx.getCashflow() : [];
      const income = (Array.isArray(source) ? source : []).filter(x => x && x.direction === '유입' && x.status === '완료' && x.id)
        .map(x => ({ id: s(x.id, 40), date: s(x.date, 10), project: s(x.project, 100), account: s(x.account, 100), category: s(x.category, 60), item: s(x.item, 120), counterparty: s(x.counterparty, 120), amount: Math.max(0, int(x.amount)) }));
      return ctx.sendJson(res, 200, { ok: true, items: income });
    }
    if (p === '/all' && req.method === 'GET') return ctx.sendJson(res, 200, { ok: true, items, marks, cfg, readOnly });
    if (p === '/log' && req.method === 'GET') return ctx.sendJson(res, 200, { ok: true, logs: logs.slice(0, 2000) });

    // 한 건 추가·수정 (상태·관리자 메모 포함)
    if (p === '/item' && req.method === 'POST') return body(req, res, 20000, (d) => {
      const old = d.id ? find(String(d.id)) : null;
      const now = new Date().toISOString();
      const base = old ? { id: old.id, by: old.by, att: old.att || [], reply: old.reply || '', createdAt: old.createdAt } : { id: newId(), by: session.username, att: [], reply: '', createdAt: now };
      const incomeId = session.role === 'admin' ? s(d.incomeId, 40) : s(old && old.incomeId, 40);
      if (incomeId) {
        const source = typeof ctx.getCashflow === 'function' ? ctx.getCashflow() : [];
        const income = (Array.isArray(source) ? source : []).find(x => x && String(x.id) === incomeId && x.direction === '유입' && x.status === '완료');
        if (!income && !(old && old.incomeId === incomeId)) return ctx.sendJson(res, 400, { ok: false, error: '연결할 수입 거래가 없거나 완료 상태가 아닙니다. 기존 연결을 유지하거나 연결을 해제한 뒤 다시 선택하세요.' });
        if (!/수수료/.test(String(d.cat ?? (old && old.cat) ?? ''))) return ctx.sendJson(res, 400, { ok: false, error: '수입 연결은 분류에 수수료가 포함된 지출에만 가능합니다.' });
      }
      const r = cleanItem({ ...(old || {}), ...d, incomeId, src: d.src || (old && old.src) }, { ...base, status: STATUSES.includes(d.status) ? d.status : (old ? old.status : '미확인'), note: s(d.note ?? (old && old.note), 300), updatedAt: now });
      if (!r) return ctx.sendJson(res, 400, { ok: false, error: '날짜와 금액을 확인해 주세요.' });
      let act = '추가';
      if (old) { act = old.status !== r.status ? '상태 변경' : '수정'; Object.assign(old, r); } else items.push(r);
      saveItems(); log(session.username, act, desc(r) + (act === '상태 변경' ? ' → ' + r.status : ''));
      return ctx.sendJson(res, 200, { ok: true, item: old || r });
    });
    // 여러 건 추가 (엑셀 붙여넣기 · 카드 이용내역)
    if (p === '/items' && req.method === 'POST') return body(req, res, 5_000_000, (d) => {
      const now = new Date().toISOString(); const src = d.src === 'card' ? 'card' : 'report';
      const list = (Array.isArray(d.items) ? d.items : []).slice(0, 5000).map((o) => cleanItem({ ...o, src }, { id: newId(), by: session.username, status: '미확인', note: '', reply: '', att: [], createdAt: now, updatedAt: now })).filter(Boolean);
      if (!list.length) return ctx.sendJson(res, 400, { ok: false, error: '추가할 건을 찾지 못했습니다. 머리글(날짜·금액)을 확인해 주세요.' });
      let add = list, dup = 0;
      if (src === 'card') { // 같은 카드 이용내역을 두 번 넣지 않도록
        const key = (r) => [r.date, r.time, r.emp, r.merchant, r.amount].join('|'); const have = {};
        for (const r of items) if (r.src === 'card') have[key(r)] = (have[key(r)] || 0) + 1;
        const seen = {}; add = list.filter((r) => { const k = key(r); seen[k] = (seen[k] || 0) + 1; if (seen[k] <= (have[k] || 0)) { dup++; return false; } return true; });
      }
      items.push(...add); saveItems();
      log(session.username, src === 'card' ? '카드 내역 추가' : '보고 일괄 추가', `${add.length}건${dup ? `, 중복 ${dup}건 건너뜀` : ''}`);
      return ctx.sendJson(res, 200, { ok: true, items: add, dup });
    });
    if (p === '/delete' && req.method === 'POST') return body(req, res, 200000, (d) => {
      const ids = new Set((Array.isArray(d.ids) ? d.ids : [d.id]).map(String));
      const gone = items.filter((r) => ids.has(r.id)); if (!gone.length) return ctx.sendJson(res, 404, { ok: false, error: '찾을 수 없습니다.' });
      items = items.filter((r) => !ids.has(r.id)); gone.forEach((r) => removeAtt(r.att)); saveItems();
      log(session.username, '삭제', gone.length === 1 ? desc(gone[0]) : `${gone.length}건`);
      return ctx.sendJson(res, 200, { ok: true, removed: gone.length });
    });
    if (p === '/cfg' && req.method === 'POST') return body(req, res, 5000, (d) => {
      cfg = cleanCfg(d); writeJson(F.cfg, cfg); log(session.username, '검사 기준 변경', `한도 ${cfg.lim} · 식대 ${cfg.meal} · 심야 ${cfg.night}시`);
      return ctx.sendJson(res, 200, { ok: true, cfg });
    });
    // 통장 대조 표시 (통장관리 거래 id 기준)
    if (p === '/mark' && req.method === 'POST') return body(req, res, 5000, (d) => {
      if (!ctx.hasBankAccess(session)) return deny(res, '통장 대조는 통장관리 권한도 있어야 합니다.');
      const tx = String(d.tx || ''); if (!okId(tx)) return ctx.sendJson(res, 400, { ok: false, error: '잘못된 요청입니다.' });
      const tag = TAGS.includes(d.tag) ? d.tag : ''; const link = okId(d.link) && find(d.link) ? String(d.link) : ''; const note = s(d.note, 200);
      if (!tag && !link && !note) delete marks[tx]; else marks[tx] = { tag: link ? '' : tag, link, note, by: session.username, at: new Date().toISOString() };
      writeJson(F.marks, marks);
      log(session.username, '통장 표시', `${s(d.label, 80)} → ${link ? '보고 연결' : tag || '자동 판단'}${note ? ' (' + note + ')' : ''}`);
      return ctx.sendJson(res, 200, { ok: true, mark: marks[tx] || null });
    });

    return ctx.sendJson(res, 404, { ok: false, error: '지원하지 않는 결제 보고 요청입니다.' });
  }
  return { handle, dir };
}

module.exports = { create, _test: { cleanItem, cleanCfg } };
