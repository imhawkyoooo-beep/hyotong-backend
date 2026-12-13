// 통장관리 (계좌 · 은행 거래내역 · 자동분류 · 정기입금 · 법인/현장 계좌표)
//
// 저장 위치: DATA_DIR/bank/
//   meta.json          계좌 목록 · 분류 항목 · 자동분류 규칙 · 정기입금 · 불러오기 기록
//   tx-YYYY-MM.json    그 달의 거래내역 (달마다 나눠 저장해 한 번에 쓰는 양을 줄임)
//   directory.json     법인별 · 현장별 계좌표 (계좌번호 원본, 코드 저장소에는 넣지 않음)
//  - 기존 data.json · users.json · uploads 는 건드리지 않습니다.
//  - 모든 저장은 tmp → rename 으로 원자적으로 하고, 직전 파일을 .prev 로 1세대 보관합니다.
//  - 파일을 읽지 못하면 빈 데이터로 덮어쓰지 않도록 쓰기를 막습니다.
//
// 권한 (서버에서 검사)
//  - 대표(admin) 또는 'bank' 권한을 받은 직원만 조회·수정
//  - 전체 복원 · 계좌표 교체는 대표만
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEF_IN = ['분양수수료', '용역비', '임대료', '이자수입', '대여금 회수', '계좌간이체', '기타입금'];
const DEF_OUT = ['급여', '분양팀 수수료', '임차료·관리비', '공과금', '세금', '카드대금', '대출상환', '광고·판촉비', '업무경비', '계좌간이체', '기타출금'];
const MONTH_RE = /^\d{4}-\d{2}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^\d{2}:\d{2}(:\d{2})?$/;
const ID_RE = /^[A-Za-z0-9_-]{1,40}$/;

const s = (v, max) => String(v ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
const n = (v) => { const x = Number(v); return Number.isFinite(x) ? Math.round(x) : 0; };
const newId = () => Date.now().toString(36) + crypto.randomBytes(5).toString('hex');
const okId = (v) => ID_RE.test(String(v || ''));

function cleanAccount(a) {
  if (!a || typeof a !== 'object') return null;
  const id = okId(a.id) ? String(a.id) : newId();
  const name = s(a.name, 60);
  if (!name) return null;
  return { id, kind: a.kind === 'personal' ? 'personal' : 'company', company: s(a.company, 60), bank: s(a.bank, 40) || '은행', name, num: s(a.num, 40), memo: s(a.memo, 1000), reminderDate: DATE_RE.test(s(a.reminderDate, 10)) ? s(a.reminderDate, 10) : '' };
}
function cleanCats(c) {
  const list = (v, def) => { const a = (Array.isArray(v) ? v : def).map((x) => s(x, 30)).filter(Boolean); return [...new Set(a)].slice(0, 60); };
  return { in: list(c && c.in, DEF_IN), out: list(c && c.out, DEF_OUT) };
}
function cleanRule(r) { if (!r) return null; const kw = s(r.kw, 60); const cat = s(r.cat, 30); if (!kw || !cat) return null; return { kw, dir: r.dir === 'in' || r.dir === 'out' ? r.dir : '', cat }; }
function cleanRec(r) { if (!r) return null; const kw = s(r.kw, 60); if (!kw) return null; return { name: s(r.name, 60) || kw, kw, amount: Math.max(0, n(r.amount)), day: Math.min(31, Math.max(1, n(r.day) || 1)), acc: okId(r.acc) ? String(r.acc) : '' }; }
function cleanImport(i) { if (!i || !okId(i.id)) return null; return { id: String(i.id), file: s(i.file, 120), acc: okId(i.acc) ? String(i.acc) : '', at: s(i.at, 30), count: n(i.count), added: n(i.added), dup: n(i.dup), by: s(i.by, 40) }; }
function cleanTx(t, { keepId = true } = {}) {
  if (!t || typeof t !== 'object') return null;
  const date = s(t.date, 10);
  if (!DATE_RE.test(date) || Number.isNaN(Date.parse(date))) return null;
  const inAmt = Math.abs(n(t.inAmt)), outAmt = Math.abs(n(t.outAmt));
  if (!inAmt && !outAmt) return null;
  const time = s(t.time, 8);
  const bal = t.bal === null || t.bal === undefined || t.bal === '' ? null : n(t.bal);
  return {
    id: keepId && okId(t.id) ? String(t.id) : newId(), acc: okId(t.acc) ? String(t.acc) : '',
    date, time: TIME_RE.test(time) ? time : '', inAmt, outAmt, bal,
    desc: s(t.desc, 200), kind: s(t.kind, 40), memo: s(t.memo, 300), cat: s(t.cat, 30),
    seq: Math.max(0, n(t.seq)), imp: okId(t.imp) ? String(t.imp) : '',
  };
}
function cleanDirRow(r, site) {
  if (!r) return null;
  const row = { co: s(r.co, 60), bank: s(r.bank, 40), num: s(r.num, 40), memo: s(r.memo, 200) };
  if (site) { row.site = s(r.site, 80); row.mgr = s(r.mgr, 60); }
  return row.co || row.num ? row : null;
}
const dupKey = (acc, t) => [acc, t.date, t.time, t.inAmt, t.outAmt, t.bal, t.desc].join('|');
function applyRules(t, rules) {
  if (t.cat) return false;
  const d = (t.desc + ' ' + (t.kind || '')).toLowerCase();
  for (const r of rules) {
    if (!r.kw) continue;
    if (r.dir === 'in' && !(t.inAmt > 0)) continue;
    if (r.dir === 'out' && !(t.outAmt > 0)) continue;
    if (d.includes(r.kw.toLowerCase())) { t.cat = r.cat; return true; }
  }
  return false;
}

function create({ dataRoot, ctx }) {
  const dir = path.join(dataRoot, 'bank');
  fs.mkdirSync(dir, { recursive: true });
  const metaFile = path.join(dir, 'meta.json');
  const dirFile = path.join(dir, 'directory.json');
  const notesFile = path.join(dir, 'notes.json');
  let readOnly = false;

  function readJson(file, fallback) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
      if (fs.existsSync(file)) { readOnly = true; console.error('[통장관리] 파일을 읽지 못해 저장을 중지합니다:', path.basename(file), e.message); }
      return fallback;
    }
  }
  function writeJson(file, value) {
    if (readOnly) throw new Error('통장관리 자료 파일을 읽지 못해 저장을 막았습니다. 서버 기록을 확인하세요.');
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(value), { encoding: 'utf8', mode: 0o600 });
    if (fs.existsSync(file)) { try { fs.copyFileSync(file, file + '.prev'); } catch {} }
    fs.renameSync(tmp, file);
  }

  // ---------- 불러오기 ----------
  const m0 = readJson(metaFile, null) || {};
  let meta = {
    version: 1,
    accounts: (m0.accounts || []).map(cleanAccount).filter(Boolean),
    cats: cleanCats(m0.cats),
    rules: Array.isArray(m0.rules) ? m0.rules.map(cleanRule).filter(Boolean) : [{ kw: '결산이자', dir: 'in', cat: '이자수입' }],
    recurring: (m0.recurring || []).map(cleanRec).filter(Boolean),
    imports: (m0.imports || []).map(cleanImport).filter(Boolean),
    updatedAt: m0.updatedAt || null,
  };
  const months = new Map(); // 'YYYY-MM' -> [tx]
  for (const f of fs.readdirSync(dir)) {
    const m = f.match(/^tx-(\d{4}-\d{2})\.json$/);
    if (!m) continue;
    const arr = readJson(path.join(dir, f), []);
    if (Array.isArray(arr)) months.set(m[1], arr.map((t) => cleanTx(t)).filter(Boolean));
  }
  let directory = (() => { const d = readJson(dirFile, null) || {}; return { corp: (d.corp || []).map((r) => cleanDirRow(r, false)).filter(Boolean), site: (d.site || []).map((r) => cleanDirRow(r, true)).filter(Boolean) }; })();
  // 계정별 비공개 메모장
  let privateNotes = readJson(notesFile, {});
  if (!privateNotes || typeof privateNotes !== 'object' || Array.isArray(privateNotes)) { readOnly = true; privateNotes = {}; }

  const allTxs = () => [...months.values()].flat();
  const findTx = (id) => { for (const arr of months.values()) { const t = arr.find((x) => x.id === id); if (t) return t; } return null; };
  function addTx(t) { const k = t.date.slice(0, 7); if (!months.has(k)) months.set(k, []); months.get(k).push(t); return k; }
  function saveMeta() { meta.updatedAt = new Date().toISOString(); writeJson(metaFile, meta); }
  function saveMonths(keys) {
    for (const k of new Set(keys)) {
      if (!MONTH_RE.test(k)) continue;
      const file = path.join(dir, `tx-${k}.json`);
      const arr = months.get(k) || [];
      if (!arr.length) { months.delete(k); if (fs.existsSync(file)) { if (readOnly) throw new Error('저장을 막았습니다.'); fs.copyFileSync(file, file + '.prev'); fs.rmSync(file, { force: true }); } continue; }
      writeJson(file, arr);
    }
  }
  function removeTxWhere(pred) {
    const touched = [];
    let count = 0;
    for (const [k, arr] of months) { const keep = arr.filter((t) => !pred(t)); if (keep.length !== arr.length) { count += arr.length - keep.length; months.set(k, keep); touched.push(k); } }
    return { touched, count };
  }

  // ---------- 권한 ----------
  function access(req, res) {
    const session = ctx.getSessionInfo(req);
    if (!session) { ctx.sendJson(res, 401, { ok: false, error: 'login_required' }); return null; }
    if (!ctx.hasBankAccess(session)) { ctx.sendJson(res, 403, { ok: false, error: '통장관리 권한이 없습니다. 대표자에게 권한을 요청하세요.' }); return null; }
    return session;
  }
  const isAdmin = (session) => session.role === 'admin';
  function body(req, res, limit, fn) {
    if (!ctx.requireSameOrigin(req, res)) return;
    ctx.readBody(req, limit, (raw, tooLarge) => {
      if (tooLarge) return ctx.sendJson(res, 413, { ok: false, error: '보낸 자료가 너무 큽니다.' });
      let d; try { d = JSON.parse(raw || '{}'); } catch { return ctx.sendJson(res, 400, { ok: false, error: 'JSON 형식이 올바르지 않습니다.' }); }
      try { fn(d || {}); } catch (e) { console.error('[통장관리]', e.message); ctx.sendJson(res, 500, { ok: false, error: e.message || '저장에 실패했습니다.' }); }
    });
  }
  const view = (session) => ({ accounts: meta.accounts.map(a => isAdmin(session) ? a : { ...a, num: a.num ? '••••••' + a.num.replace(/\D/g, '').slice(-4) : '', memo: '', reminderDate: '' }), cats: meta.cats, rules: meta.rules, recurring: meta.recurring, imports: meta.imports.slice(0, 300), updatedAt: meta.updatedAt });

  // ---------- 요청 처리 ----------
  function handle(req, res, url) {
    const session = access(req, res);
    if (!session) return;
    const p = url.pathname.slice('/api/bank'.length) || '/';

    if (p === '/state' && req.method === 'GET') {
      return ctx.sendJson(res, 200, { ok: true, meta: view(session), txs: allTxs(), directory, admin: isAdmin(session), readOnly });
    }
    if (p === '/notes' && req.method === 'GET') {
      return ctx.sendJson(res, 200, { ok: true, notes: Array.isArray(privateNotes[session.username]) ? privateNotes[session.username] : [] });
    }
    if (p === '/notes/upsert' && req.method === 'POST') return body(req, res, 100_000, (d) => {
      const id = okId(d.id) ? String(d.id) : newId();
      const title = s(d.title, 120);
      const content = String(d.content ?? '').replace(/\u0000/g, '').slice(0, 20000);
      if (!title && !content.trim()) return ctx.sendJson(res, 400, { ok: false, error: '제목이나 내용을 입력해 주세요.' });
      const notes = Array.isArray(privateNotes[session.username]) ? privateNotes[session.username].slice() : [];
      const at = new Date().toISOString(), ix = notes.findIndex(x => x.id === id), previous = ix >= 0 ? notes[ix] : null;
      const note = { id, title: title || '제목 없음', content, createdAt: previous?.createdAt || at, updatedAt: at };
      if (ix >= 0) notes[ix] = note;
      else { if (notes.length >= 300) return ctx.sendJson(res, 400, { ok: false, error: '메모는 계정당 최대 300개까지 저장할 수 있습니다.' }); notes.unshift(note); }
      privateNotes[session.username] = notes.sort((a,b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
      writeJson(notesFile, privateNotes);
      ctx.addAudit(session.username, previous ? 'bank_note_update' : 'bank_note_create', id, title.slice(0,120));
      return ctx.sendJson(res, 200, { ok: true, notes: privateNotes[session.username] });
    });
    if (p === '/notes/delete' && req.method === 'POST') return body(req, res, 10000, (d) => {
      const id = String(d.id || '');
      if (!okId(id)) return ctx.sendJson(res, 400, { ok: false, error: '잘못된 메모입니다.' });
      const notes = Array.isArray(privateNotes[session.username]) ? privateNotes[session.username] : [];
      const next = notes.filter(x => x.id !== id);
      if (next.length === notes.length) return ctx.sendJson(res, 404, { ok: false, error: '메모를 찾을 수 없습니다.' });
      privateNotes[session.username] = next;
      writeJson(notesFile, privateNotes);
      ctx.addAudit(session.username, 'bank_note_delete', id, '');
      return ctx.sendJson(res, 200, { ok: true, notes: next });
    });


    // 계좌 · 분류 · 규칙 · 정기입금 (보낸 항목만 바꿈)
    //  - accounts: 보낸 계좌만 추가·수정 (목록에 없는 계좌를 지우지 않음 → 두 사람이 동시에 고쳐도 안전)
    //  - deleteAccounts: 지울 계좌 id. 그 계좌의 거래도 함께 삭제
    if (p === '/meta' && req.method === 'POST') return body(req, res, 1_000_000, (d) => {
      const touched = [];
      if (Array.isArray(d.accounts)) {
        for (const incoming of d.accounts) {
          const a = cleanAccount(incoming); if (!a) continue;
          const k = meta.accounts.findIndex((x) => x.id === a.id);
          if (!isAdmin(session)) { if (k >= 0) { a.num = meta.accounts[k].num; a.memo = meta.accounts[k].memo || ''; a.reminderDate = meta.accounts[k].reminderDate || ''; } else { a.num = ''; a.memo = ''; a.reminderDate = ''; } }
          if (k >= 0) meta.accounts[k] = a; else if (meta.accounts.length < 300) meta.accounts.push(a);
        }
      }
      if (Array.isArray(d.deleteAccounts)) {
        const del = new Set(d.deleteAccounts.map(String).filter(okId));
        const gone = meta.accounts.filter((a) => del.has(a.id));
        if (gone.length) {
          meta.accounts = meta.accounts.filter((a) => !del.has(a.id));
          const r = removeTxWhere((t) => del.has(t.acc));
          touched.push(...r.touched);
          ctx.addAudit(session.username, 'bank_account_delete', gone.map((a) => a.bank + ' ' + a.name).join(', ').slice(0, 300), `거래 ${r.count}건 함께 삭제`);
        }
      }
      if (d.cats) meta.cats = cleanCats(d.cats);
      if (Array.isArray(d.rules)) meta.rules = d.rules.map(cleanRule).filter(Boolean).slice(0, 1000);
      if (Array.isArray(d.recurring)) meta.recurring = d.recurring.map(cleanRec).filter(Boolean).slice(0, 300);
      saveMonths(touched); saveMeta();
      return ctx.sendJson(res, 200, { ok: true, meta: view(session) });
    });

    // 거래 분류 · 메모 수정 (여러 건 한 번에)
    if (p === '/tx' && req.method === 'POST') return body(req, res, 5_000_000, (d) => {
      const list = Array.isArray(d.updates) ? d.updates.slice(0, 50000) : [];
      const touched = []; let changed = 0;
      for (const u of list) {
        if (!u || !okId(u.id)) continue;
        const t = findTx(u.id); if (!t) continue;
        if ('cat' in u) t.cat = s(u.cat, 30);
        if ('memo' in u) t.memo = s(u.memo, 300);
        touched.push(t.date.slice(0, 7)); changed++;
      }
      saveMonths(touched);
      return ctx.sendJson(res, 200, { ok: true, changed });
    });

    // 은행 엑셀에서 읽은 거래 추가 (서버에서 중복 확인 · 자동분류)
    if (p === '/import' && req.method === 'POST') return body(req, res, 20_000_000, (d) => {
      const acc = String(d.acc || '');
      if (!meta.accounts.some((a) => a.id === acc)) return ctx.sendJson(res, 400, { ok: false, error: '계좌를 먼저 골라 주세요.' });
      const impId = okId(d.id) ? String(d.id) : newId();
      if (meta.imports.some((i) => i.id === impId)) return ctx.sendJson(res, 409, { ok: false, error: '이미 가져온 파일입니다.' });
      const rows = (Array.isArray(d.txs) ? d.txs : []).slice(0, 100000).map((t) => cleanTx({ ...t, acc, imp: impId, cat: '' }, { keepId: false })).filter(Boolean);
      if (!rows.length) return ctx.sendJson(res, 400, { ok: false, error: '가져올 거래가 없습니다. 열 연결을 확인해 주세요.' });
      const have = {}; for (const t of allTxs()) { if (t.acc !== acc) continue; const k = dupKey(acc, t); have[k] = (have[k] || 0) + 1; }
      // 같은 시각·같은 금액 거래가 한 파일에 여러 번 있으면 개수만큼 살리고, 이미 있는 개수만큼만 중복으로 봄
      const seen = {}; const added = []; let dup = 0; const touched = [];
      for (const t of rows) {
        const k = dupKey(acc, t); seen[k] = (seen[k] || 0) + 1;
        if (seen[k] <= (have[k] || 0)) { dup++; continue; }
        applyRules(t, meta.rules); touched.push(addTx(t)); added.push(t);
      }
      meta.imports.unshift({ id: impId, file: s(d.file, 120), acc, at: new Date().toISOString(), count: rows.length, added: added.length, dup, by: session.username });
      meta.imports = meta.imports.slice(0, 1000);
      saveMonths(touched); saveMeta();
      ctx.addAudit(session.username, 'bank_import', s(d.file, 120), `추가 ${added.length}건, 중복 ${dup}건`);
      return ctx.sendJson(res, 200, { ok: true, added: added.length, dup, txs: added, meta: view(session) });
    });

    // 불러오기 되돌리기 (그 파일로 추가된 거래 삭제)
    if (p === '/undo-import' && req.method === 'POST') return body(req, res, 10000, (d) => {
      const id = String(d.id || ''); if (!okId(id)) return ctx.sendJson(res, 400, { ok: false, error: '잘못된 요청입니다.' });
      const r = removeTxWhere((t) => t.imp === id);
      meta.imports = meta.imports.filter((i) => i.id !== id);
      saveMonths(r.touched); saveMeta();
      ctx.addAudit(session.username, 'bank_import_undo', id, `거래 ${r.count}건 삭제`);
      return ctx.sendJson(res, 200, { ok: true, removed: r.count, meta: view(session) });
    });

    // 전체 백업 내려받기
    if (p === '/export' && req.method === 'GET') {
      const payload = JSON.stringify({ app: '효신통합관리-통장관리', exportedAt: new Date().toISOString(), ...meta, txs: allTxs(), directory });
      return ctx.send(res, 200, payload, 'application/json; charset=utf-8', { 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent('통장관리_백업_' + new Date().toISOString().slice(0, 10) + '.json')}` });
    }

    // 전체 교체 (백업 복원 · PC용 효신 통장관리 자료 옮기기) — 대표만
    if (p === '/restore' && req.method === 'POST') return body(req, res, 60_000_000, (d) => {
      if (!isAdmin(session)) return ctx.sendJson(res, 403, { ok: false, error: '전체 복원은 대표자만 할 수 있습니다.' });
      const src = d.data || {};
      if (!Array.isArray(src.accounts) || !Array.isArray(src.txs)) return ctx.sendJson(res, 400, { ok: false, error: '통장관리 백업 파일이 아닙니다. (accounts, txs 가 없음)' });
      const accounts = src.accounts.map(cleanAccount).filter(Boolean);
      const accIds = new Set(accounts.map((a) => a.id));
      const txs = src.txs.map((t) => cleanTx(t)).filter((t) => t && accIds.has(t.acc));
      // 현재 자료를 통째로 보관한 뒤 교체
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const bdir = path.join(dir, 'before-restore-' + stamp); fs.mkdirSync(bdir, { recursive: true });
      for (const f of fs.readdirSync(dir)) if (/\.json$/.test(f)) fs.copyFileSync(path.join(dir, f), path.join(bdir, f));
      const old = [...months.keys()];
      months.clear(); for (const t of txs) addTx(t);
      meta = { version: 1, accounts, cats: cleanCats(src.cats), rules: (src.rules || []).map(cleanRule).filter(Boolean), recurring: (src.recurring || []).map(cleanRec).filter(Boolean), imports: (src.imports || []).map(cleanImport).filter(Boolean), updatedAt: null };
      saveMonths([...old, ...months.keys()]); saveMeta();
      if (src.directory && (Array.isArray(src.directory.corp) || Array.isArray(src.directory.site))) {
        directory = { corp: (src.directory.corp || []).map((r) => cleanDirRow(r, false)).filter(Boolean), site: (src.directory.site || []).map((r) => cleanDirRow(r, true)).filter(Boolean) };
        writeJson(dirFile, directory);
      }
      ctx.addAudit(session.username, 'bank_restore', s(d.file, 120), `계좌 ${accounts.length}개, 거래 ${txs.length}건`);
      return ctx.sendJson(res, 200, { ok: true, accounts: accounts.length, txs: txs.length, skipped: src.txs.length - txs.length });
    });

    // 법인별 · 현장별 계좌표 교체 — 대표만
    if (p === '/directory' && req.method === 'POST') return body(req, res, 2_000_000, (d) => {
      if (!isAdmin(session)) return ctx.sendJson(res, 403, { ok: false, error: '계좌표 교체는 대표자만 할 수 있습니다.' });
      const next = { corp: Array.isArray(d.corp) ? d.corp.map((r) => cleanDirRow(r, false)).filter(Boolean).slice(0, 2000) : directory.corp, site: Array.isArray(d.site) ? d.site.map((r) => cleanDirRow(r, true)).filter(Boolean).slice(0, 2000) : directory.site };
      writeJson(dirFile, next); directory = next;
      ctx.addAudit(session.username, 'bank_directory', 'directory', `법인별 ${next.corp.length}개, 현장별 ${next.site.length}개`);
      return ctx.sendJson(res, 200, { ok: true, directory });
    });

    return ctx.sendJson(res, 404, { ok: false, error: '지원하지 않는 통장관리 요청입니다.' });
  }

  return { handle, dir };
}

module.exports = { create, _test: { cleanTx, dupKey, applyRules } };
