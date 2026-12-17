/**
 * ============================================================================
 *  효성프렌즈 9기 미션 허브 — Google Apps Script 백엔드 (Code.gs)
 * ============================================================================
 *
 *  ■ 이 파일이 하는 일
 *    - 웹앱(index.html)과 Google Sheets 사이의 JSON API (GET / POST)
 *    - 서포터즈 제출 · 운영자 검수 · 공지 · 일정 · 명부를 하나의 상태(State)로
 *      저장하고, 모든 사용자가 같은 데이터를 보게 함
 *    - 사람이 읽을 수 있는 미러 시트 2개를 자동 갱신
 *        · 「제출 링크」  : 제출 건별 링크 · 제출일시 · 지각 · 검수상태 · 피드백
 *        · 「발행 수량」  : 숏폼 / 롱폼 / 블로그 / 채널횻횻 자동 집계
 *
 *  ■ 설치 순서
 *    1. Google Drive > 새로 만들기 > Google 스프레드시트
 *    2. 확장 프로그램 > Apps Script
 *    3. 이 파일 내용 전체를 Code.gs에 붙여넣고 저장 (Ctrl/Cmd + S)
 *    4. (선택) 편집기에서 setupSpreadsheet 함수를 한 번 실행 → 시트 자동 생성
 *    5. 배포 > 새 배포 > 유형 "웹 앱"
 *         · 실행 대상: 나
 *         · 액세스 권한: 모든 사용자
 *       → 배포 후 나오는 웹앱 URL(.../exec)을 복사
 *    6. 웹앱(index.html) > 운영자 로그인 > [동기화·백업]에 URL 붙여넣고 [저장·연결]
 *
 *  ■ API
 *    GET  ?action=ping                 → {ok, version, time}
 *    GET  ?action=state                → {ok, rev, updatedAt, state}
 *    POST {action:"save", rev, state}  → {ok, rev, updatedAt, counts}
 *    POST {action:"reset", confirm:"RESET"} → 전체 삭제
 *
 *  ■ 주의
 *    - 웹앱 URL을 아는 사람은 누구나 읽고 쓸 수 있습니다. URL을 외부에 공개하지 말고,
 *      필요하면 아래 API_TOKEN 규칙을 켜세요(스크립트 속성 API_TOKEN = 원하는 값,
 *      그리고 웹앱 설정의 URL 끝에 ?token=값 을 붙임).
 *    - 상태는 45,000자 단위로 나누어 STATE 시트에 저장합니다(셀 50,000자 제한 대응).
 * ============================================================================
 */

var VERSION = '1.0.0';
var STATE_SHEET = 'STATE';
var MIRROR_SHEET = '제출 링크';
var COUNT_SHEET = '발행 수량';
var LOG_SHEET = '로그';
var CHUNK_SIZE = 45000;
var MAX_BYTES = 8 * 1024 * 1024; // 8MB

var MEDIA_LABELS = {
  'IG릴스': 'IG 릴스',
  'YT숏츠': 'YT 숏츠',
  'YT롱폼': 'YT 롱폼',
  '블로그': '블로그',
  '채널횻횻': '채널횻횻'
};

var BUCKETS = [
  { key: 'short',   label: '숏폼',     media: ['IG릴스', 'YT숏츠'] },
  { key: 'long',    label: '롱폼',     media: ['YT롱폼'] },
  { key: 'blog',    label: '블로그',   media: ['블로그'] },
  { key: 'channel', label: '채널횻횻', media: ['채널횻횻'] }
];

/* ---------------------------------------------------------------------------
 *  라우팅
 * ------------------------------------------------------------------------- */
function doGet(e) {
  try {
    var p = (e && e.parameter) || {};
    var action = p.action || 'state';

    if (action === 'ping') {
      return json({ ok: true, action: 'ping', version: VERSION, time: new Date().toISOString() });
    }
    if (action === 'state') {
      var box = readState();
      return json({
        ok: true,
        version: VERSION,
        rev: box.rev,
        updatedAt: box.updatedAt,
        state: box.state
      });
    }
    if (action === 'counts') {
      var st = readState().state;
      return json({ ok: true, version: VERSION, counts: countByBucket(st) });
    }
    return json({ ok: false, error: '알 수 없는 요청입니다: ' + action });
  } catch (err) {
    return json({ ok: false, error: errorText(err) });
  }
}

function doPost(e) {
  var lock = LockService.getScriptLock();
  var locked = false;
  try {
    locked = lock.tryLock(25000);
  } catch (err) {
    return json({ ok: false, error: 'LockService 오류: ' + errorText(err) });
  }
  if (!locked) {
    return json({ ok: false, error: '다른 저장이 진행 중입니다. 잠시 후 다시 시도해 주세요.' });
  }

  try {
    var body = parseBody(e);
    if (!checkToken(body)) {
      return json({ ok: false, error: '토큰이 올바르지 않습니다.' });
    }
    var action = body.action || 'save';

    if (action === 'save') {
      var incoming = body.state;
      if (!incoming || typeof incoming !== 'object') {
        return json({ ok: false, error: 'state 값이 없습니다.' });
      }
      var sanitized = sanitizeState(incoming);
      var raw = JSON.stringify(sanitized);
      if (raw.length > MAX_BYTES) {
        return json({ ok: false, error: '데이터가 너무 큽니다(8MB 초과). JSON 백업 후 정리해 주세요.' });
      }
      var saved = writeState(sanitized);
      try { syncMirror(sanitized); } catch (mirrorErr) { /* 미러 실패가 저장을 막지 않게 */ }
      appendLog(sanitized, body.client || '', saved.rev, raw.length);
      return json({
        ok: true,
        version: VERSION,
        rev: saved.rev,
        updatedAt: saved.updatedAt,
        bytes: raw.length,
        counts: countByBucket(sanitized)
      });
    }

    if (action === 'reset') {
      if (body.confirm !== 'RESET') {
        return json({ ok: false, error: 'confirm 값이 필요합니다.' });
      }
      var sh = stateSheet();
      sh.clearContents();
      writeState({ meta: { rev: 1, updatedAt: new Date().toISOString() } });
      return json({ ok: true, version: VERSION, rev: 1, updatedAt: new Date().toISOString() });
    }

    return json({ ok: false, error: '알 수 없는 요청입니다: ' + action });
  } catch (err) {
    return json({ ok: false, error: errorText(err) });
  } finally {
    lock.releaseLock();
  }
}

/* ---------------------------------------------------------------------------
 *  상태 저장 / 읽기
 * ------------------------------------------------------------------------- */
function stateSheet() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName(STATE_SHEET);
  if (!sh) {
    sh = ss.insertSheet(STATE_SHEET);
    sh.getRange(1, 1, 1, 4).setValues([['updatedAt', 'rev', 'chunkIndex', 'chunk']]);
    sh.hideSheet();
  }
  return sh;
}

function readState() {
  var sh = stateSheet();
  var last = sh.getLastRow();
  if (last < 2) return { state: null, rev: 0, updatedAt: '' };

  var values = sh.getRange(2, 1, last - 1, 4).getValues();
  if (!values || !values.length) return { state: null, rev: 0, updatedAt: '' };

  var rev = Number(values[0][1] || 0);
  var updatedAt = values[0][0];
  var parts = [];
  for (var i = 0; i < values.length; i++) {
    parts.push({ i: Number(values[i][2] || i), c: String(values[i][3] == null ? '' : values[i][3]) });
  }
  parts.sort(function (a, b) { return a.i - b.i; });
  var raw = parts.map(function (p) { return p.c; }).join('');

  var state = null;
  if (raw) {
    try { state = JSON.parse(raw); } catch (err) { state = null; }
  }
  return {
    state: state,
    rev: rev,
    updatedAt: updatedAt ? new Date(updatedAt).toISOString() : ''
  };
}

function writeState(state) {
  var sh = stateSheet();
  var raw = JSON.stringify(state);
  var chunks = [];
  for (var i = 0; i < raw.length; i += CHUNK_SIZE) {
    chunks.push(raw.slice(i, i + CHUNK_SIZE));
  }
  var rev = Number((state && state.meta && state.meta.rev) || 0);
  var now = new Date();

  sh.clearContents();
  sh.getRange(1, 1, 1, 4).setValues([['updatedAt', 'rev', 'chunkIndex', 'chunk']]);
  if (chunks.length) {
    var rows = chunks.map(function (c, idx) { return [now, rev, idx, c]; });
    sh.getRange(2, 1, rows.length, 4).setValues(rows);
  }
  return { rev: rev, updatedAt: now.toISOString(), bytes: raw.length, chunks: chunks.length };
}

/* ---------------------------------------------------------------------------
 *  사람이 읽는 미러 시트
 * ------------------------------------------------------------------------- */
function syncMirror(state) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var supporters = state.supporters || [];
  var missions = state.missions || [];
  var submissions = state.submissions || [];

  var nameOf = {};
  supporters.forEach(function (p) { nameOf[p.id] = p.name; });
  var missionOf = {};
  missions.forEach(function (m) { missionOf[m.id] = m; });

  /* --- 1) 제출 링크 --- */
  var sh = ss.getSheetByName(MIRROR_SHEET);
  if (!sh) sh = ss.insertSheet(MIRROR_SHEET);
  sh.clear();
  var head = ['회차', '미션', '이름', '매체', '링크', '제출일시', '지각여부', '검수상태', '피드백', '검수일시'];
  var rows = [head];
  submissions
    .slice()
    .sort(function (a, b) { return String(a.submittedAt || '').localeCompare(String(b.submittedAt || '')); })
    .forEach(function (s) {
      var m = missionOf[s.missionId] || {};
      rows.push([
        m.round || '',
        m.title || '(삭제된 미션)',
        nameOf[s.supporterId] || '(삭제된 서포터즈)',
        MEDIA_LABELS[s.media] || s.media || '',
        s.url || '',
        s.submittedAt || '',
        isLate(s, m) ? '지각' : '정시',
        s.status || '',
        s.feedback || '',
        s.reviewedAt || ''
      ]);
    });
  sh.getRange(1, 1, rows.length, head.length).setValues(rows);
  sh.getRange(1, 1, 1, head.length).setFontWeight('bold').setBackground('#0F2744').setFontColor('#FFFFFF');
  sh.setFrozenRows(1);
  if (rows.length > 1) sh.getRange(2, 4, rows.length - 1, 1).setHorizontalAlignment('center');
  sh.autoResizeColumns(1, 3);
  sh.setColumnWidth(5, 320);
  sh.setColumnWidth(9, 320);

  /* --- 2) 발행 수량 --- */
  var cnt = ss.getSheetByName(COUNT_SHEET);
  if (!cnt) cnt = ss.insertSheet(COUNT_SHEET);
  cnt.clear();

  var counts = countByBucket(state);
  var out = [
    ['효성프렌즈 9기 콘텐츠 발행 수량 (승인 기준)'],
    ['집계 시각', new Date()],
    [],
    ['구분', '발행 수량'],
    ['숏폼 (IG 릴스 · YT 숏츠)', counts.short],
    ['롱폼 (YT 롱폼)', counts.long],
    ['블로그', counts.blog],
    ['채널횻횻', counts.channel],
    ['TOTAL', counts.total],
    [],
    ['검수 상태', '건수'],
    ['검수 대기', counts.pending],
    ['승인', counts.approved],
    ['수정 권고', counts.revise],
    ['필수 수정', counts.fix],
    [],
    ['미션별 현황'],
    ['회차', '미션', '마감일', '제출 인원', '제출 건수', '승인 건수']
  ];
  missions
    .slice()
    .sort(function (a, b) {
      if ((a.round || 0) !== (b.round || 0)) return (a.round || 0) - (b.round || 0);
      return String(a.dueDate || '').localeCompare(String(b.dueDate || ''));
    })
    .forEach(function (m) {
      var list = submissions.filter(function (s) { return s.missionId === m.id; });
      var people = {};
      list.forEach(function (s) { people[s.supporterId] = true; });
      out.push([
        m.round || '',
        m.title || '',
        m.dueDate || '',
        Object.keys(people).length,
        list.length,
        list.filter(function (s) { return s.status === '승인'; }).length
      ]);
    });

  cnt.getRange(1, 1, out.length, 6).setValues(padRows(out, 6));
  cnt.getRange(1, 1).setFontSize(13).setFontWeight('bold').setFontColor('#0F2744');
  cnt.getRange(4, 1, 1, 2).setFontWeight('bold').setBackground('#F26522').setFontColor('#FFFFFF');
  cnt.getRange(9, 1, 1, 2).setFontWeight('bold').setBackground('#E8EEF6');
  cnt.getRange(16, 1, 2, 6).setFontWeight('bold').setBackground('#F7F9FC');
  cnt.autoResizeColumns(1, 6);
}

function padRows(rows, width) {
  return rows.map(function (r) {
    var out = r.slice();
    while (out.length < width) out.push('');
    return out;
  });
}

function countByBucket(state) {
  var res = { short: 0, long: 0, blog: 0, channel: 0, total: 0, pending: 0, approved: 0, revise: 0, fix: 0 };
  var subs = (state && state.submissions) || [];
  subs.forEach(function (s) {
    if (s.status === '승인') res.approved++;
    else if (s.status === '검수 대기') res.pending++;
    else if (s.status === '수정 권고') res.revise++;
    else if (s.status === '필수 수정') res.fix++;

    if (s.status !== '승인') return;
    for (var i = 0; i < BUCKETS.length; i++) {
      if (BUCKETS[i].media.indexOf(s.media) >= 0) {
        res[BUCKETS[i].key]++;
        res.total++;
        return;
      }
    }
  });
  return res;
}

function isLate(sub, mission) {
  if (!mission || !mission.dueDate || !sub.submittedAt) return false;
  var due = new Date(String(mission.dueDate).replace(' ', 'T'));
  var at = new Date(String(sub.submittedAt).replace(' ', 'T'));
  if (isNaN(due.getTime()) || isNaN(at.getTime())) return false;
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(mission.dueDate))) due.setHours(23, 59, 59, 0);
  return at.getTime() > due.getTime();
}

/* ---------------------------------------------------------------------------
 *  로그 · 정리
 * ------------------------------------------------------------------------- */
function appendLog(state, client, rev, bytes) {
  try {
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var sh = ss.getSheetByName(LOG_SHEET);
    if (!sh) {
      sh = ss.insertSheet(LOG_SHEET);
      sh.appendRow(['시각', 'rev', 'client', '서포터즈', '미션', '제출', 'bytes']);
      sh.getRange(1, 1, 1, 7).setFontWeight('bold').setBackground('#0F2744').setFontColor('#FFFFFF');
    }
    sh.appendRow([
      new Date(), rev, client,
      (state.supporters || []).length,
      (state.missions || []).length,
      (state.submissions || []).length,
      bytes
    ]);
    if (sh.getLastRow() > 2000) sh.deleteRows(2, sh.getLastRow() - 2000);
  } catch (err) { /* 로그 실패는 무시 */ }
}

function sanitizeState(s) {
  s = s || {};
  s.meta = s.meta || { rev: 1, updatedAt: new Date().toISOString() };
  s.meta.rev = Number(s.meta.rev || 1);
  s.settings = s.settings || {};
  ['supporters', 'missions', 'submissions', 'notices', 'guides', 'events', 'links'].forEach(function (k) {
    if (!Array.isArray(s[k])) s[k] = [];
  });
  s.submissions = s.submissions.filter(function (x) { return x && x.missionId && x.supporterId && x.url; });
  return s;
}

/* ---------------------------------------------------------------------------
 *  유틸
 * ------------------------------------------------------------------------- */
function json(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function parseBody(e) {
  if (!e) return {};
  try {
    if (e.postData && e.postData.contents) {
      return JSON.parse(e.postData.contents);
    }
  } catch (err) { /* fallthrough */ }
  return (e && e.parameter) || {};
}

function errorText(err) {
  if (!err) return '알 수 없는 오류';
  return String(err.message || err);
}

function checkToken(body) {
  var props = PropertiesService.getScriptProperties();
  var expected = props.getProperty('API_TOKEN');
  if (!expected) return true; // 토큰 미설정 → 열린 웹앱
  var got = (body && body.token) || '';
  return String(got) === String(expected);
}

/* ---------------------------------------------------------------------------
 *  최초 1회 실행: 시트 준비 (선택)
 * ------------------------------------------------------------------------- */
function setupSpreadsheet() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  [STATE_SHEET, MIRROR_SHEET, COUNT_SHEET, LOG_SHEET].forEach(function (name) {
    if (!ss.getSheetByName(name)) ss.insertSheet(name);
  });
  var state = ss.getSheetByName(STATE_SHEET);
  state.getRange(1, 1, 1, 4).setValues([['updatedAt', 'rev', 'chunkIndex', 'chunk']]);
  state.hideSheet();
  var log = ss.getSheetByName(LOG_SHEET);
  log.getRange(1, 1, 1, 7).setValues([['시각', 'rev', 'client', '서포터즈', '미션', '제출', 'bytes']]);
  log.getRange(1, 1, 1, 7).setFontWeight('bold').setBackground('#0F2744').setFontColor('#FFFFFF');
  SpreadsheetApp.getUi().alert('준비 완료\\n\\n이제 배포 > 새 배포 > 웹 앱으로 배포하고 /exec 주소를 웹앱 설정에 넣으세요.');
}
