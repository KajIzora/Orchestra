'use strict';

const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { createSshRunner, assertValidSshHost } = require('./remote_cursor_tracker');
const {
  DEFAULT_TAIL_BYTES, normalizeGrokSummary, parseJsonlLines, GROK_BOOKEND_UPDATES, grokUpdatesRecordMs,
  grokWatchWorkSince,
} = require('./grok_session_tracker');

const MAX_FILE_BYTES = 512 * 1024; // one explicit forward read
// Each snapshot file window is the local reader's own bounded tail (lib/grok_session_tracker.js
// DEFAULT_TAIL_BYTES): the remote completion/generation evaluation reads exactly what a local one reads.
const TAIL_WINDOW_BYTES = DEFAULT_TAIL_BYTES;
// Raw window bytes one snapshot may carry. The parent's two windows always fit; a declared child whose
// windows would exceed it is that child's own SOURCE_CAP (explicit unknown), never a partial success.
const MAX_TOTAL_BYTES = 10 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 12 * 1024 * 1024; // the wire, below the shared SSH runner's 16 MiB ceiling
const MAX_DECODED_BYTES = 64 * 1024 * 1024; // a deflated reply, inflated
const MAX_CHILDREN = 8;
const DEFAULT_TTL_MS = 750;
// A completed or paused binding is polled only for re-arm (its events tail): that light read is reused longer,
// but only once the session has been quiet this long on the remote host's own clock (review delta L-E).
const DEFAULT_IDLE_TTL_MS = 2000;
const CHILD_BIRTH_GRACE_MS = 5000; // keep equal to the remote CHILD_BIRTH_GRACE_MS
const DISCOVER_MAX_RUNS = 1000; // the most rows one discovery may list (the local auto-context check)
const QUESTION_LEASE_MAX_BYTES = 16 * 1024 * 1024; // lib/grok_native_question.js verification bound
const HISTORY_MAX_BYTES = 16 * 1024 * 1024; // lib/live_feed_provider_history_loader.js DEFAULT_MAX_ARTIFACT_BYTES

// This command reads only the genuine remote Grok sessions tree. Python handles filesystem
// identity/byte boundaries; all completion, gate and rearm semantics stay in the shared JS reader.
const REMOTE_READ_PY = String.raw`
import os, sys, json, base64, stat, time, re, signal, hashlib, zlib
A = json.loads(base64.b64decode('__ARGS__'))
MAX_FILE = 524288
TAIL = 1048576
MAX_TOTAL = 10485760
PAGE_TOTAL = 8388608
PROMPT_LINES_TOTAL = 262144
PROMPT_LINES_CAP = 1048576
LEASE_MAX = 16777216
HISTORY_MAX = 16777216
SCAN_MAX = 268435456
BOOKEND_MAX = 1048576
SCAN_BUDGET = 67108864
SCAN_SECONDS = 1.5
BOOKENDS = (b'task_backgrounded', b'subagent_spawned', b'scheduled_task_created', b'task_completed', b'subagent_finished', b'scheduled_task_deleted')
BOOKEND_NAMES = tuple(x.decode('ascii') for x in BOOKENDS)
MAX_OUTPUT = 12582912
COMPRESS_OVER = 1048576
MAX_CHILDREN = 8
CHILD_BIRTH_GRACE_MS = 5000
ALLOWED = ('events.jsonl', 'updates.jsonl', 'summary.json', 'chat_history.jsonl')
SUMMARY_KEYS = ('current_model_id', 'reasoning_effort', 'head_branch', 'session_summary', 'last_active_at')
budget = 0
limit = MAX_TOTAL
guards = []
sessions_seen = []
class SourceError(Exception):
  def __init__(self, code): self.code = code

def fail(code): raise SourceError(code)
def alarm(*_): fail('SOURCE_TIMEOUT')
signal.signal(signal.SIGALRM, alarm)
ALARM_SECONDS = A['alarm'] if isinstance(A.get('alarm'), int) and 1 <= A['alarm'] <= 30 else 6
ALARM_DEADLINE = time.time() + ALARM_SECONDS
signal.alarm(ALARM_SECONDS)
def rearm_after_scan_timeout():
  # signal.alarm is one-shot: a SOURCE_TIMEOUT the bookend scan absorbed (it never fails the snapshot) spent
  # it. Re-arm it for the reads that remain: the rest of the original budget, and at least one second
  # (review delta NEW-4).
  signal.alarm(max(1, int(ALARM_DEADLINE - time.time() + 0.999)))
def sid_ok(s): return isinstance(s, str) and re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_-]{0,127}', s) is not None
state_home = os.environ.get('GROK_HOME', '').strip() or os.path.join(os.environ.get('HOME', ''), '.grok')
if not os.path.isabs(state_home): fail('INVALID_GROK_HOME')
ROOT = os.path.realpath(os.path.join(state_home, 'sessions'))
def signature(st): return (st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns)
def groups():
  try:
    out = []
    seen = 0
    with os.scandir(ROOT) as entries:
      for e in entries:
        seen += 1
        if seen > 16384 or len(out) >= 4096: fail('SOURCE_SCAN_CAP')
        if e.is_dir(follow_symlinks=False): out.append(e.path)
    return out
  except FileNotFoundError: fail('MISSING_SOURCE')

def validate_dir(p, sid):
  if not sid_ok(sid) or not isinstance(p, str) or not os.path.isabs(p): fail('INVALID_SESSION_PATH')
  if any(x in ('.', '..') for x in p.split('/')): fail('INVALID_SESSION_PATH')
  real = os.path.realpath(p)
  rel = os.path.relpath(real, ROOT).split(os.sep)
  if p != real or len(rel) != 2 or rel[0] == '..' or rel[-1] != sid: fail('FOREIGN_SESSION_PATH')
  if not os.path.isdir(real): fail('MISSING_SOURCE')
  sessions_seen.append((real, sid))
  return real

def resolve(sid, supplied=''):
  if not sid_ok(sid): fail('INVALID_SESSION_ID')
  if supplied: return validate_dir(supplied, sid)
  found = []
  for g in groups():
    p = os.path.join(g, sid)
    if os.path.lexists(p): found.append(validate_dir(p, sid))
  if len(found) != 1: fail('MISSING_SOURCE' if not found else 'AMBIGUOUS_SESSION')
  return found[0]

def open_source(d, name):
  if name not in ALLOWED: fail('INVALID_SOURCE_FILE')
  p = os.path.join(d, name)
  if os.path.realpath(p) != p: fail('FOREIGN_SOURCE_PATH')
  fd = os.open(p, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0))
  st = os.fstat(fd)
  if not stat.S_ISREG(st.st_mode):
    os.close(fd); fail('INVALID_SOURCE_FILE')
  return p, fd, st

def pread_all(fd, length, start):
  out = []
  got = 0
  while got < length:
    chunk = os.pread(fd, min(length - got, 4194304), start + got)
    if not chunk: break
    out.append(chunk); got += len(chunk)
  return b''.join(out)

def read_file(d, name, maximum=MAX_FILE, offset=None, partial=False, guard=True, account=True):
  # offset None: the bounded tail the local reader reads (its leading partial line dropped).
  # A tail with partial=True also carries the trailing bytes after its last newline, exactly as the
  # local tail does; text/nextOffset always end on a complete line (the forward cursor's boundary).
  global budget
  p, fd, st = open_source(d, name)
  try:
    if offset is not None and (offset < 0 or offset > st.st_size): fail('SOURCE_TRUNCATED')
    start = offset if offset is not None else max(0, st.st_size - maximum)
    if offset and os.pread(fd, 1, offset - 1) != b'\n': fail('INVALID_LINE_OFFSET')
    data = pread_all(fd, min(maximum, st.st_size - start), start)
    if signature(os.fstat(fd)) != signature(st): fail('SOURCE_CHANGED')
    if offset is None and start > 0:
      nl = data.find(b'\n')
      start += len(data) if nl < 0 else nl + 1
      data = b'' if nl < 0 else data[nl+1:]
    rest = b''
    if name == 'summary.json':
      if start or len(data) != st.st_size: fail('SOURCE_CAP')
      next_offset = start + len(data)
    else:
      nl = data.rfind(b'\n')
      if nl < 0 and len(data) == maximum and start + len(data) < st.st_size: fail('SOURCE_LINE_CAP')
      rest = data if nl < 0 else data[nl+1:]
      data = b'' if nl < 0 else data[:nl+1]
      next_offset = start + len(data)
    keep_rest = partial and rest and next_offset + len(rest) == st.st_size
    if account:
      budget += len(data) + (len(rest) if keep_rest else 0)
      if budget > limit: fail('SOURCE_CAP')
    text = data.decode('utf-8', errors='strict')
    if guard: guards.append((p, signature(st)))
    out = {'text': text, 'start': start, 'size': st.st_size, 'nextOffset': next_offset,
      'mtime_ms': st.st_mtime_ns / 1000000, 'identity': str(st.st_dev)+':'+str(st.st_ino),
      'complete': start == 0 and next_offset == st.st_size, 'sha256': hashlib.sha256(data).hexdigest()}
    if keep_rest:
      out['partial'] = rest.decode('utf-8', errors='replace')
      out['sha256_to_end'] = hashlib.sha256(data + rest).hexdigest()
    elif name != 'summary.json' and next_offset == st.st_size:
      out['sha256_to_end'] = out['sha256']
    return out
  finally: os.close(fd)

def window_need(d, name, maximum):
  try:
    st = os.stat(os.path.join(d, name), follow_symlinks=False)
    return min(st.st_size, maximum)
  except OSError: return 0

def read_optional(d, name, maximum=TAIL, partial=True):
  # A genuinely absent file is ABSENT (the local reader's ENOENT: grok flushes updates.jsonl at its first
  # turn boundary); every other failure keeps its own code.
  try: return read_file(d, name, maximum, partial=partial)
  except FileNotFoundError: return {'error': {'code': 'ABSENT'}}
  except Exception as e:
    # SOURCE_CHANGED (an append between the window's two fstats) goes to the bounded re-read in
    # consistent_result instead of becoming a per-file error for the poll (review grok LOW 8).
    if getattr(e, 'code', '') in ('SOURCE_TIMEOUT', 'SOURCE_CAP', 'SOURCE_CHANGED'): raise
    return {'error': {'code': getattr(e, 'code', 'SOURCE_READ_FAILED')}}

def records(f):
  if f.get('error'): fail(f['error']['code'])
  try:
    # '\n' only, as the local reader splits: str.splitlines() also splits on U+2028/U+2029, \x0b, \x0c,
    # \x1c-\x1e and \x85, which JSON writers leave unescaped inside strings (review delta M-D).
    out = [json.loads(x) for x in f['text'].split('\n') if x.strip()]
    if any(not isinstance(x, dict) for x in out): fail('MALFORMED_SOURCE')
    return out
  except (ValueError, UnicodeError): fail('MALFORMED_SOURCE')

def record_identity(rows, sid):
  for r in rows:
    for obj in (r, r.get('params', {})):
      if not isinstance(obj, dict): fail('MALFORMED_SOURCE')
      for key in ('session_id', 'sessionId'):
        if key in obj and obj[key] != sid: fail('FOREIGN_SESSION_ID')

def project_summary(raw):
  # The summary fields the shared readers use (discovery and history alike): SUMMARY_KEYS plus info.id/cwd.
  out = {k: raw[k] for k in SUMMARY_KEYS if k in raw}
  out['info'] = {k: raw['info'][k] for k in ('id', 'cwd') if k in raw['info']}
  return out

def read_summary(d, sid, guard=True):
  sf = read_file(d, 'summary.json', 131072, guard=guard)
  try: summary = json.loads(sf['text'])
  except ValueError: fail('MALFORMED_SUMMARY')
  if not isinstance(summary, dict) or not isinstance(summary.get('info'), dict) or summary['info'].get('id') != sid: fail('FOREIGN_SESSION_ID')
  return summary

def read_signals(d):
  # U11 context meter: only the two numeric fields of the optional, small signals.json ever leave
  # this host. Never guarded and never fatal: a missing, oversized or malformed file states nothing.
  p = os.path.join(d, 'signals.json')
  try:
    if os.path.realpath(p) != p: return None
    fd = os.open(p, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0))
    try:
      st = os.fstat(fd)
      if not stat.S_ISREG(st.st_mode) or st.st_size > 16384: return None
      data = os.pread(fd, st.st_size, 0)
    finally: os.close(fd)
    value = json.loads(data.decode('utf-8', errors='strict'))
  except SourceError: raise
  except Exception: return None
  if not isinstance(value, dict): return None
  out = {}
  for key in ('contextTokensUsed', 'contextWindowTokens'):
    v = value.get(key)
    if isinstance(v, (int, float)) and not isinstance(v, bool): out[key] = v
  if not out: return None
  out['mtime_ms'] = st.st_mtime_ns / 1000000
  return out

def read_usage_cost(d, sid):
  # Per-session cost: only grok's own usage.json session total/turn numbers, its session id and
  # clock leave this host. Optional and never fatal; a foreign, partial or malformed file states nothing.
  p = os.path.join(d, 'usage.json')
  try:
    if os.path.realpath(p) != p: return None
    fd = os.open(p, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0))
    try:
      st = os.fstat(fd)
      if not stat.S_ISREG(st.st_mode) or st.st_size > 262144: return None
      data = os.pread(fd, st.st_size, 0)
    finally: os.close(fd)
    value = json.loads(data.decode('utf-8', errors='strict'))
  except SourceError: raise
  except Exception: return None
  if not isinstance(value, dict) or value.get('sessionId') != sid or not isinstance(value.get('updatedAt'), str): return None
  sess = value.get('session')
  if not isinstance(sess, dict): return None
  def count(v): return isinstance(v, int) and not isinstance(v, bool) and v >= 0
  def flagged(o): return isinstance(o, dict) and any(('partial' in k.lower() or 'incomplete' in k.lower()) and v is True for k, v in o.items())
  if not count(sess.get('costUsdTicks')) or flagged(value) or flagged(sess): return None
  out = {'sessionId': sid, 'updatedAt': value['updatedAt'][:64], 'costUsdTicks': sess['costUsdTicks']}
  for key in ('turnCount', 'modelCalls'):
    if count(sess.get(key)): out[key] = sess[key]
  turns = [t for t in value.get('turns') or [] if isinstance(t, dict) and isinstance(t.get('turnNumber'), int) and not isinstance(t.get('turnNumber'), bool)]
  if turns:
    last = max(turns, key=lambda t: t['turnNumber'])
    if count(last.get('costUsdTicks')) and not flagged(last): out['lastTurnNumber'] = last['turnNumber']; out['lastTurnCostUsdTicks'] = last['costUsdTicks']
  out['mtime_ms'] = st.st_mtime_ns / 1000000
  return out

def session(sid, supplied='', declared_child=False):
  d = resolve(sid, supplied)
  try: summary = read_summary(d, sid)
  except FileNotFoundError:
    # A parent-declared child writes events.jsonl before its summary.json (grok 1.0.62 writes the summary
    # at the child's first token). Until then its identity is its own records, exactly as the local reader
    # (grokSessionIdentityMatches): at least one record names the child and none names another session.
    if not declared_child: raise
    summary = None
  if declared_child and budget + sum(window_need(d, n, TAIL) for n in ('events.jsonl', 'updates.jsonl')) > limit: fail('SOURCE_CAP')
  files = {name: read_optional(d, name+'.jsonl') for name in ('events', 'updates')}
  for f in files.values():
    if not f.get('error'): record_identity(records(f), sid)
  if summary is None and (files['events'].get('error') or not any(r.get('session_id') == sid for r in records(files['events']))):
    fail('MISSING_SOURCE')
  return {'session_id': sid, 'session_dir': d, 'summary': summary, 'files': files}

def event_ms_int(r):
  # A record's ts as whole epoch ms, exactly as Date.parse reads it (sub-millisecond digits truncated), so a
  # floor computed here never lands above the shared evaluator's (review delta N-2).
  import datetime
  try: dt = datetime.datetime.fromisoformat(r.get('ts', '').replace('Z', '+00:00'))
  except (ValueError, TypeError, AttributeError): return 0
  return int(dt.replace(microsecond=0).timestamp()) * 1000 + dt.microsecond // 1000

def no_constant(_): raise ValueError('non-JSON constant')

def bookend_record(line, floor):
  # lib/grok_session_tracker.js projectGrokBookendRecord: the fields of one outstanding-work bookend the shared
  # fold reads. A record whose own agentTimestampMs is before the floor is left out; any other clock shape is
  # kept (the shared fold applies the exact floor). Lines JSON.parse would refuse (NaN, Infinity) are skipped.
  try: r = json.loads(line.decode('utf-8', errors='replace'), parse_constant=no_constant)
  except ValueError: return None
  if not isinstance(r, dict): return None
  p = r.get('params')
  u = p.get('update') if isinstance(p, dict) else None
  if not isinstance(u, dict) or u.get('sessionUpdate') not in BOOKEND_NAMES: return None
  meta = p.get('_meta')
  ms = meta.get('agentTimestampMs') if isinstance(meta, dict) else None
  if isinstance(ms, (int, float)) and not isinstance(ms, bool) and ms != 0 and ms < floor: return None
  out = {k: r[k] for k in ('timestamp', 'session_id') if k in r}
  q = {k: p[k] for k in ('sessionId', 'session_id') if k in p}
  if isinstance(meta, dict) and 'agentTimestampMs' in meta: q['_meta'] = {'agentTimestampMs': meta['agentTimestampMs']}
  v = {k: u[k] for k in ('sessionUpdate', 'task_id', 'child_session_id', 'subagent_id', 'next_fire_at', 'will_wake', 'output_file') if k in u}
  if isinstance(u.get('monitor_description'), str): v['monitor_description'] = ''
  s = u.get('task_snapshot')
  if isinstance(s, dict) and 'task_id' in s: v['task_snapshot'] = {'task_id': s['task_id']}
  q['update'] = v
  out['params'] = q
  return out

def scan_lines(fd, begin, end, floor, deadline):
  # The bookend records of the complete lines in [begin, end). Stops at a line end once the byte or time budget
  # is spent: (records, reached, done). Only projections are kept (bookend_record).
  out = []
  pos = begin
  carry = b''
  while pos < end and pos - begin < SCAN_BUDGET and time.time() < deadline:
    chunk = os.pread(fd, min(4194304, end - pos), pos)
    if not chunk: fail('SOURCE_TRUNCATED')
    pos += len(chunk)
    buf = carry + chunk
    cut = buf.rfind(b'\n') + 1
    region, carry = buf[:cut], buf[cut:]
    lines = {}
    for needle in BOOKENDS:
      i = region.find(needle)
      while i >= 0:
        s = region.rfind(b'\n', 0, i) + 1
        e = region.find(b'\n', i)
        if e < 0: e = len(region)
        lines[s] = e
        i = region.find(needle, e)
    for s in sorted(lines):
      r = bookend_record(region[s:lines[s]], floor)
      if r is not None: out.append(r)
  reached = pos - len(carry)
  return out, reached, pos >= end

def guard_digest(fd, at):
  s = max(0, at - 4096)
  return hashlib.sha256(pread_all(fd, at - s, s)).hexdigest()

def record_ms(r):
  # The bookend's own agentTimestampMs when it is a plain number; any other clock shape is kept (the shared fold decides).
  m = r['params'].get('_meta')
  v = m.get('agentTimestampMs') if isinstance(m, dict) else None
  return v if isinstance(v, (int, float)) and not isinstance(v, bool) else None

def is_num(v): return isinstance(v, (int, float)) and not isinstance(v, bool)
def is_int(v): return isinstance(v, int) and not isinstance(v, bool)

PRESCAN = {}
def prescan(d):
  # Review delta M-A: the parent's bookend scan before its bounded updates tail is incremental and runs BEFORE
  # the window reads, outside their identity guard. A request-carried cursor (from this watch's previous
  # snapshot) is honoured only when the file identity and the digest of the 4 KiB before it match; the scan
  # then reads only the bytes after it, up to where the tail can begin. Budgeted per call (SCAN_BUDGET bytes,
  # SCAN_SECONDS): an unfinished scan returns its progress as the next cursor. Never raises into the snapshot:
  # a read error is the scan's own SOURCE_READ_FAILED, and its fd is closed on every failure (review NEW-4).
  # A sticky cap cursor (review NEW-3: this file already went over BOOKEND_MAX from that floor) is honoured on
  # the same identity at an unshrunk size, and nothing is scanned: attach_bookends answers SOURCE_CAP again.
  if 'value' in PRESCAN: return PRESCAN['value']
  PRESCAN['value'] = None
  since = A.get('bookend_since_ms')
  if not is_num(since): return None
  value, fd = None, None
  try:
    try: p, fd, st = open_source(d, 'updates.jsonl')
    except (OSError, SourceError) as e:
      if getattr(e, 'code', '') != 'SOURCE_TIMEOUT': return None
      raise
    ident = str(st.st_dev)+':'+str(st.st_ino)
    c = A.get('bookend_cursor')
    begin, floor, known = 0, 0, []
    if isinstance(c, dict) and c.get('capped') is True and c.get('identity') == ident and is_num(c.get('floor_ms')) \
        and is_int(c.get('size')) and 0 < c['size'] <= st.st_size:
      value = {'capped': True, 'identity': ident, 'floor': c['floor_ms']}
    else:
      if isinstance(c, dict) and c.get('identity') == ident and is_int(c.get('scanned_to')) \
          and 0 < c['scanned_to'] <= st.st_size and is_num(c.get('floor_ms')) \
          and isinstance(c.get('guard'), str) and os.pread(fd, 1, c['scanned_to'] - 1) == b'\n' and guard_digest(fd, c['scanned_to']) == c['guard']:
        begin, floor = c['scanned_to'], c['floor_ms']
        known = [x for x in (c.get('spawns') or []) if isinstance(x, dict) and isinstance(x.get('params'), dict)][:64]
      limit_at = max(0, st.st_size - TAIL)
      if begin > SCAN_MAX or limit_at > SCAN_MAX: value = {'error': 'SOURCE_CAP'}
      else:
        recs, reached, done = scan_lines(fd, begin, limit_at, floor, time.time() + SCAN_SECONDS) if limit_at > begin else ([], begin, True)
        value = {'fd': fd, 'identity': ident, 'begin': begin, 'floor': floor, 'known': known, 'records': recs, 'reached': reached, 'done': done}
  except SourceError as e:
    value = {'error': e.code}
    if e.code == 'SOURCE_TIMEOUT': rearm_after_scan_timeout()
  except OSError: value = {'error': 'SOURCE_READ_FAILED'}
  finally:
    if fd is not None and (value is None or 'fd' not in value):
      try: os.close(fd)
      except OSError: pass
  PRESCAN['value'] = value
  return value

def turn_floor(parent):
  ev = parent['files']['events']
  if ev.get('error'): return 0
  starts = [event_ms_int(r) for r in records(ev) if r.get('type') == 'turn_started']
  return starts[-1] if starts else 0

def attach_bookends(parent):
  # Only a snapshot asked for a watch's link (bookend_since_ms) carries them; the floor is the oldest floor
  # the shared fold applies: the link, or the current turn when it is earlier (a permission re-arm link).
  # Inside the guard only the few bytes between the prescan and the window start are scanned. Any scan
  # failure is the bookends' own error (completion unknown); the feed snapshot never fails because of it.
  global budget
  up = parent['files']['updates']
  if up.get('error') or up['start'] == 0: return
  pre = prescan(parent['session_dir'])
  if pre is None: return
  def fail_bookends(code, reset=True): up['bookends'] = {'error': {'code': code}, 'reset': reset}
  def cap_bookends(cap_floor):
    # Review delta NEW-3: a sticky cap marker. The next snapshot sends it back and scans nothing until the file
    # identity changes, the file shrinks or the floor rises above cap_floor; completion stays unknown meanwhile.
    up['bookends'] = {'error': {'code': 'SOURCE_CAP'}, 'reset': True,
      'capped': {'identity': up['identity'], 'floor_ms': cap_floor, 'size': up['size']}}
  if pre.get('error'): return fail_bookends(pre['error'])
  since = A.get('bookend_since_ms')
  tf = turn_floor(parent)
  floor = 0 if since <= 0 else (min(since, tf) if tf > 0 else since)
  if pre.get('capped'):
    if pre['identity'] != up['identity']: return fail_bookends('SOURCE_CHANGED')
    # Records at or after a lower floor include those after the capped one: still over the cap. A higher floor
    # may fit: drop the marker so the next snapshot scans again from byte 0.
    if floor > pre['floor']: return fail_bookends('SOURCE_TRUNCATED')
    return cap_bookends(pre['floor'])
  if pre['identity'] != up['identity'] or pre['reached'] > up['start']: return fail_bookends('SOURCE_CHANGED')
  if pre['floor'] > floor: return fail_bookends('SOURCE_TRUNCATED')
  recs, reached, done = pre['records'], pre['reached'], pre['done']
  try:
    if done and reached < up['start']:
      gap, reached, done = scan_lines(pre['fd'], reached, up['start'], pre['floor'], time.time() + SCAN_SECONDS)
      recs = recs + gap
    guard = guard_digest(pre['fd'], reached)
  except SourceError as e:
    if e.code == 'SOURCE_TIMEOUT': rearm_after_scan_timeout()
    return fail_bookends(e.code)
  except OSError: return fail_bookends('SOURCE_READ_FAILED')
  recs = [r for r in recs if not (record_ms(r) and record_ms(r) < floor)]
  total = sum(len(json.dumps(r, ensure_ascii=False).encode('utf-8')) + 1 for r in recs)
  if total > BOOKEND_MAX: return cap_bookends(floor)
  # The snapshot's own byte budget: over it, the bookends are unknown and the window reads keep their budget.
  if budget + total > limit: return fail_bookends('SOURCE_CAP')
  budget += total
  up['bookends'] = {'identity': pre['identity'], 'from': pre['begin'], 'scanned_to': reached, 'guard': guard, 'floor_ms': floor,
    'records': recs, 'known_spawns': pre['known'], 'complete': done and reached == up['start']}

def declared_children(parent):
  ev = records(parent['files']['events'])
  uf = parent['files']['updates']
  # No updates.jsonl yet: no declarations (the local reader's ENOENT), not a lost census.
  if (uf.get('error') or {}).get('code') == 'ABSENT': return []
  up = records(uf)
  if uf['start'] > 0:
    # The current-turn census must see spawns before the bounded tail too: without their complete scan it is
    # unknown. The cursor carries the spawns this watch's earlier scans found; the new scan adds the rest.
    b = uf.get('bookends')
    if not b: fail('SOURCE_TRUNCATED')
    if b.get('error'): fail(b['error']['code'])
    if not b.get('complete'): fail('SOURCE_TRUNCATED')
    up = b['known_spawns'] + b['records'] + up
  starts = [event_ms_int(r) for r in ev if r.get('type') == 'turn_started']
  floor = starts[-1] if starts else 0
  # The current native turn anchors child admission. When the bounded events tail does not reach back to
  # it and the updates tail declares children, which of them are current is unknown: omission is never an
  # empty census. With no declaration in the updates tail the shared evaluator reads no child (as locally).
  spawns = any(isinstance(r.get('params'), dict) and isinstance(r['params'].get('update'), dict)
    and r['params']['update'].get('sessionUpdate') == 'subagent_spawned' for r in up)
  if not starts and parent['files']['events']['start'] > 0 and spawns: fail('SOURCE_TRUNCATED')
  found = []
  parent['_spawned_ms'] = {}
  for r in up:
    params = r.get('params', {})
    u = params.get('update', {})
    if u.get('sessionUpdate') != 'subagent_spawned': continue
    ms = params.get('_meta', {}).get('agentTimestampMs')
    if not isinstance(ms, (int, float)):
      stamp = r.get('timestamp', 0)
      ms = stamp*1000 if isinstance(stamp, (int, float)) else 0
    if not floor or not isinstance(ms, (int, float)) or not ms: fail('UNKNOWN_CHILD_BOOKEND')
    if ms > time.time()*1000: fail('FUTURE_CHILD_BOOKEND')
    if ms < floor: continue
    child = u.get('child_session_id') or u.get('subagent_id')
    if not sid_ok(child) or child == parent['session_id']: fail('FOREIGN_CHILD_ID')
    if child not in found: found.append(child)
    parent['_spawned_ms'][child] = max(ms, parent['_spawned_ms'].get(child, 0))
    if len(found) > MAX_CHILDREN: fail('SOURCE_CHILD_CAP')
  return found

def spawn_names(r, target):
  u = r.get('params', {}).get('update', {}) if isinstance(r, dict) else {}
  return isinstance(u, dict) and u.get('sessionUpdate') == 'subagent_spawned' and (u.get('child_session_id') or u.get('subagent_id')) == target

def declared_by_parent(parent, target):
  # An explicit summary/forward read may target any child this parent's own updates declared, in any turn:
  # a completion-wake turn re-reads the woken child that the previous turn spawned (the local carry).
  f = parent['files']['updates']
  if any(spawn_names(r, target) for r in records(f)): return True
  if f['complete']: return False
  # The bounded window does not hold the whole file: scan it on this host (nothing more leaves it).
  # A file replaced during the scan fails the final identity guard (the parent read already holds it).
  p, fd, st = open_source(parent['session_dir'], 'updates.jsonl')
  if st.st_size > SCAN_MAX:
    os.close(fd); fail('SOURCE_CAP')
  needle = target.encode('utf-8')
  with os.fdopen(fd, 'rb') as fh:
    scanned = 0
    for line in fh:
      scanned += len(line)
      if scanned > st.st_size: break
      if needle not in line or b'subagent_spawned' not in line: continue
      try: r = json.loads(line)
      except ValueError: continue
      if spawn_names(r, target): return True
  return False

def child_dir_absent(sid):
  return not any(os.path.lexists(os.path.join(g, sid)) for g in groups())

def guarded_result(result):
  for p, expected in guards:
    if os.path.realpath(p) != p or signature(os.stat(p, follow_symlinks=False)) != expected: fail('SOURCE_CHANGED')
  for p, sid in sessions_seen[:]: validate_dir(p, sid)
  return result

def user_lines(text, chat):
  out = []
  for x in text.split('\n'):
    if not x.strip(): continue
    try: r = json.loads(x)
    except ValueError: continue
    if not isinstance(r, dict): continue
    if chat:
      if r.get('type') == 'user' and '<user_query>' in json.dumps(r.get('content'), ensure_ascii=False).lower(): out.append(x)
    else:
      p = r.get('params')
      u = p.get('update') if isinstance(p, dict) else None
      if isinstance(u, dict) and u.get('sessionUpdate') == 'user_message_chunk': out.append(x)
  total = sum(len(x) for x in out)
  if total > PROMPT_LINES_TOTAL and len(out) > 8: out = out[:4] + out[-4:]; total = sum(len(x) for x in out)
  if total > PROMPT_LINES_CAP: return {'capped': True, 'lines': []}
  return {'lines': out}

def prompt_source(d, name):
  # The picker's prompt sources: only the user records of the bounded tail the local picker reads.
  try:
    f = read_file(d, name, TAIL, partial=True, guard=False, account=False)
  except FileNotFoundError: return None
  except SourceError as e:
    if e.code == 'SOURCE_TIMEOUT': raise
    try: return {'size': os.stat(os.path.join(d, name), follow_symlinks=False).st_size, 'lines': []}
    except OSError: return None
  return {'size': f['size'], **user_lines(f['text'] + f.get('partial', ''), name == 'chat_history.jsonl')}

def discover_row(sid, d, mtime_ns):
  validate_dir(d, sid)
  row = {'session_id': sid, 'session_dir': d, 'mtime_ns': str(mtime_ns), 'summary': None}
  try:
    row['summary'] = project_summary(read_summary(d, sid, guard=False))
  except FileNotFoundError: pass
  except SourceError as e:
    if e.code in ('SOURCE_TIMEOUT', 'FOREIGN_SESSION_ID', 'FOREIGN_SOURCE_PATH'): raise
  # The events tail the local picker reads; a read that straddles a live append is retried.
  for attempt in range(3):
    try:
      row['events'] = read_file(d, 'events.jsonl', TAIL, partial=True, guard=False, account=False)
      break
    except FileNotFoundError:
      row['events'] = {'error': {'code': 'MISSING_SOURCE'}}; break
    except SourceError as e:
      if e.code == 'SOURCE_TIMEOUT' or e.code == 'FOREIGN_SOURCE_PATH': raise
      row['events'] = {'error': {'code': e.code}}
      if e.code != 'SOURCE_CHANGED': break
  row['updates'] = prompt_source(d, 'updates.jsonl')
  if not row['updates'] or not row['updates']['lines']: row['chat'] = prompt_source(d, 'chat_history.jsonl')
  return row

def row_bytes(row):
  n = 0
  ev = row.get('events') or {}
  n += len(ev.get('text', '')) + len(ev.get('partial', ''))
  for k in ('updates', 'chat'):
    if row.get(k): n += sum(len(x) for x in row[k].get('lines', []))
  return n

def discover():
  candidates = []
  scanned = 0
  for g in groups():
    with os.scandir(g) as entries:
      for e in entries:
        scanned += 1
        if scanned > 262144: fail('SOURCE_SCAN_CAP')
        if not e.is_dir(follow_symlinks=False) or not sid_ok(e.name): continue
        try: candidates.append((os.stat(os.path.join(e.path, 'events.jsonl'), follow_symlinks=False).st_mtime_ns, e.name, e.path))
        except FileNotFoundError: continue
  candidates.sort(reverse=True)
  before = A.get('before')
  if before is not None:
    if not isinstance(before, list) or len(before) != 2 or not isinstance(before[0], str) or not re.fullmatch(r'\d{1,24}', before[0]) or not sid_ok(before[1]): fail('INVALID_READ')
    cursor = (int(before[0]), before[1])
    candidates = [c for c in candidates if (c[0], c[1]) < cursor]
  want = A.get('limit')
  if not isinstance(want, int) or want < 1 or want > 1000: fail('INVALID_READ')
  result = []
  total = 0
  last = None
  for m, sid, d in candidates:
    if len(result) >= want or (result and total >= PAGE_TOTAL): break
    last = (m, sid)
    try: row = discover_row(sid, d, m)
    except SourceError as e:
      if e.code in ('FOREIGN_SESSION_ID', 'FOREIGN_SESSION_PATH', 'FOREIGN_SOURCE_PATH', 'MISSING_SOURCE', 'INVALID_SESSION_PATH'): continue
      raise
    result.append(row)
    total += row_bytes(row)
  more = last is not None and candidates and (last[0], last[1]) != (candidates[-1][0], candidates[-1][1])
  # Discovery lists a moving tree, as the local picker does: a session that disappears before the
  # final guard simply drops out of the next listing; it does not fail this page.
  del sessions_seen[:]
  return {'host': A['host'], 'sessions_root': ROOT, 'runs': result,
    'next': [str(last[0]), last[1]] if more else None, 'candidates': len(candidates)}

def lease():
  # The question lease (lib/grok_native_question.js remote seam): sha256 over exactly the byte ranges the
  # JS parser consumed from each file, on the file's own identity. Appends are allowed; a range that no
  # longer exists is SOURCE_TRUNCATED. Only digests, identities, sizes and clocks leave this host.
  d = resolve(A['session_id'], A.get('session_dir', ''))
  ranges = A.get('ranges')
  if not isinstance(ranges, dict): fail('INVALID_READ')
  out = {}
  for name in ('events', 'updates'):
    rng = ranges.get(name)
    if not isinstance(rng, list) or len(rng) != 2 or not all(isinstance(x, int) and not isinstance(x, bool) for x in rng): fail('INVALID_READ')
    s, e = rng
    if s < 0 or e < s or e - s > LEASE_MAX: fail('INVALID_READ')
    p, fd, st = open_source(d, name + '.jsonl')
    try:
      if e > st.st_size: fail('SOURCE_TRUNCATED')
      h = hashlib.sha256()
      pos = s
      while pos < e:
        chunk = os.pread(fd, min(1048576, e - pos), pos)
        if not chunk: fail('SOURCE_TRUNCATED')
        h.update(chunk); pos += len(chunk)
      now = os.fstat(fd)
      if (now.st_dev, now.st_ino) != (st.st_dev, st.st_ino) or now.st_size < e: fail('SOURCE_CHANGED')
      out[name] = {'identity': str(st.st_dev)+':'+str(st.st_ino), 'size': st.st_size, 'mtime_ms': st.st_mtime_ns / 1000000,
        'start': s, 'end': e, 'sha256': h.hexdigest()}
    finally: os.close(fd)
  return {'host': A['host'], 'session_id': A['session_id'], 'session_dir': d, 'lease': out}

def history():
  # Cold-open history: the same bounded tails the local provider-history read takes, and its summary projected
  # as discovery projects it (review grok LOW 7: the raw summary.json never crosses; a missing or malformed
  # summary is {} as locally). Record identity stays strict.
  global limit
  maximum = A.get('max_bytes')
  if not isinstance(maximum, int) or maximum < 1 or maximum > HISTORY_MAX: fail('INVALID_READ')
  limit = 2 * maximum + 262144
  sid = A['session_id']
  d = resolve(sid, A.get('session_dir', ''))
  try: summary = project_summary(read_summary(d, sid))
  except FileNotFoundError: summary = {}
  except SourceError as e:
    if e.code not in ('MALFORMED_SUMMARY', 'SOURCE_CAP'): raise
    summary = {}
  files = {}
  for name in ('events', 'updates'):
    try: files[name] = read_file(d, name + '.jsonl', maximum, partial=True)
    except FileNotFoundError:
      if name == 'events': raise
      files[name] = {'error': {'code': 'MISSING_SOURCE'}}
  for f in files.values():
    if not f.get('error'): record_identity(records(f), sid)
  return {'host': A['host'], 'session_id': sid, 'session_dir': d, 'summary_raw': summary, 'files': files}

def generation_read():
  # Re-arm for a completed or paused binding (review grok MEDIUM 4): only the parent's events tail, with the
  # snapshot's own identity checks (summary owner, record ids); no children, updates, signals or usage.
  sid = A['session_id']
  d = resolve(sid, A.get('session_dir', ''))
  read_summary(d, sid)
  ev = read_optional(d, 'events.jsonl')
  if not ev.get('error'): record_identity(records(ev), sid)
  return {'host': A['host'], 'session_id': sid, 'session_dir': d, 'sessions_root': ROOT, 'captured_at_ms': time.time()*1000, 'events': ev}

def execute():
  op = A['op']
  if op == 'discover': return discover()
  if op == 'lease': return lease()
  if op == 'history': return history()
  if op == 'generation': return generation_read()
  if op == 'snapshot': prescan(resolve(A['session_id'], A.get('session_dir', '')))
  parent = session(A['session_id'], A.get('session_dir', ''))
  if op == 'snapshot':
    signals = read_signals(parent['session_dir'])
    if signals is not None: parent['signals'] = signals
    usage_cost = read_usage_cost(parent['session_dir'], parent['session_id'])
    if usage_cost is not None: parent['usage_cost'] = usage_cost
    sessions = {parent['session_id']: parent}
    attach_bookends(parent)
    try: children = declared_children(parent)
    except SourceError as e:
      parent['children_error'] = {'code': e.code}
      parent.pop('_spawned_ms', None)
      children = []
    spawned_ms = parent.pop('_spawned_ms', {})
    for sid in children:
      try:
        sessions[sid] = session(sid, declared_child=True)
        # The child's own context reading: its own signals.json, the same two numbers and clock the parent's
        # carries (lib/live_feed_grok_child.js binds it to the child's own ended turn, as the local reader does).
        child_signals = read_signals(sessions[sid]['session_dir'])
        if child_signals is not None: sessions[sid]['signals'] = child_signals
      except Exception as e:
        if getattr(e, 'code', '') in ('SOURCE_TIMEOUT', 'SOURCE_CHANGED'): raise
        code = getattr(e, 'code', 'MISSING_SOURCE' if isinstance(e, FileNotFoundError) else 'SOURCE_READ_FAILED')
        born = spawned_ms.get(sid, 0)
        # grok writes the parent's subagent_spawned record a few hundred ms before it creates the child's
        # session dir. A child declared that recently whose dir does not exist anywhere yet is pending birth
        # (the local reader's absent child dir), not a lost source; after the grace it is MISSING_SOURCE again.
        if code == 'MISSING_SOURCE' and born and 0 <= time.time()*1000 - born <= CHILD_BIRTH_GRACE_MS and child_dir_absent(sid):
          sessions[sid] = {'session_id': sid, 'pending_birth': True, 'spawned_at_ms': born}
        else:
          sessions[sid] = {'session_id': sid, 'error': {'code': code}}
    return {'host': A['host'], 'session_id': parent['session_id'], 'session_dir': parent['session_dir'],
      'sessions_root': ROOT, 'captured_at_ms': time.time()*1000, 'sessions': sessions}
  target = A.get('target_id') or parent['session_id']
  if target != parent['session_id'] and not declared_by_parent(parent, target): fail('UNDECLARED_CHILD')
  d = parent['session_dir'] if target == parent['session_id'] else resolve(target)
  if op == 'summary':
    target_session = parent if target == parent['session_id'] else session(target, d)
    return {'host': A['host'], 'session_id': target, 'session_dir': d, 'summary': target_session['summary']}
  if op == 'forward':
    if target != parent['session_id']: read_summary(d, target)
    f = read_file(d, A['file']+'.jsonl', A['max_bytes'], A['offset'])
    rows = records(f)
    record_identity(rows, target)
    return {'host': A['host'], 'session_id': target, 'session_dir': d, 'file': A['file'], **f}
  fail('INVALID_OPERATION')

def consistent_result():
  # A live grok appends to events/updates while it works, so one grouped read can straddle a write and
  # trip the final identity guard. Re-read from scratch (fresh guards, budget and session list) a bounded
  # number of times; each successful result is still one fully guarded snapshot. A source that keeps
  # changing (replacement, continuous rewrite) still fails SOURCE_CHANGED, inside the same alarm.
  global budget, limit
  attempt = 0
  while True:
    try: return guarded_result(execute())
    except SourceError as e:
      if e.code != 'SOURCE_CHANGED' or attempt >= 2: raise
    attempt += 1
    budget = 0
    limit = MAX_TOTAL
    del guards[:]
    del sessions_seen[:]
    time.sleep(0.02 * attempt)

try:
  result = consistent_result()
  payload = json.dumps({'ok': True, 'value': result}, ensure_ascii=False).encode('utf-8')
  if len(payload) > COMPRESS_OVER:
    payload = json.dumps({'ok': True, 'bytes': len(payload), 'deflate': base64.b64encode(zlib.compress(payload, 6)).decode('ascii')}).encode('ascii')
  if len(payload) > MAX_OUTPUT: fail('SOURCE_OUTPUT_CAP')
  sys.stdout.write(payload.decode('utf-8') + '\n')
except Exception as e:
  code = getattr(e, 'code', 'MISSING_SOURCE' if isinstance(e, FileNotFoundError) else 'SOURCE_READ_FAILED')
  print(json.dumps({'ok': False, 'error': {'code': code}}))
`;

function sourceError(code) {
  const error = new Error(`Remote Grok source unavailable (${code})`);
  error.code = code;
  return error;
}
function assertSessionId(id) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id)) throw sourceError('INVALID_SESSION_ID');
  return id;
}
function remoteArgs(remote, sessionId, sessionDir) {
  const host = assertValidSshHost(remote?.host);
  const out = { host };
  if (sessionId !== undefined) out.session_id = assertSessionId(sessionId);
  if (sessionDir) {
    if (typeof sessionDir !== 'string' || !sessionDir.startsWith('/') || sessionDir.split('/').some(x => x === '..' || x === '.')) throw sourceError('INVALID_SESSION_PATH');
    out.session_dir = sessionDir;
  }
  return out;
}
function watchArgs(wt) {
  if (!wt || wt.provider !== 'grok' || wt.source !== 'ssh') throw sourceError('FOREIGN_SOURCE');
  return remoteArgs(wt, wt.session_id, wt.session_dir);
}
function buildRemoteGrokReadCommand(args) {
  const encoded = Buffer.from(JSON.stringify(args)).toString('base64');
  return `python3 -I - <<'PY'\n${REMOTE_READ_PY.replace('__ARGS__', encoded)}\nPY`;
}
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
function fileText(file, requireComplete = true) {
  // A genuinely absent remote file reads as the local reader's absent file (ENOENT), never as a lost source.
  if (file?.error?.code === 'ABSENT') throw sourceError('ENOENT');
  if (!file || file.error) throw sourceError(file?.error?.code || 'MISSING_SOURCE');
  if (requireComplete && !file.complete) throw sourceError('SOURCE_TRUNCATED');
  return file.text;
}
function validateFile(file) {
  if (file?.error) return;
  if (!file || typeof file.text !== 'string' || typeof file.identity !== 'string'
      || !Number.isSafeInteger(file.start) || !Number.isSafeInteger(file.size)
      || !Number.isSafeInteger(file.nextOffset) || file.start < 0 || file.nextOffset < file.start
      || file.nextOffset > file.size || !Number.isFinite(file.mtime_ms)
      || typeof file.complete !== 'boolean'
      || file.partial !== undefined && (typeof file.partial !== 'string' || file.nextOffset >= file.size)
      || file.sha256 !== undefined && !/^[0-9a-f]{64}$/.test(file.sha256)
      || file.sha256_to_end !== undefined && !/^[0-9a-f]{64}$/.test(file.sha256_to_end)
      || Buffer.byteLength(file.text) !== file.nextOffset - file.start
      || file.complete && (file.start !== 0 || file.nextOffset !== file.size)) throw sourceError('MALFORMED_RESPONSE');
  // The remote digest covers exactly the window's complete-line bytes: what arrived is what was read.
  if (file.sha256 !== undefined && sha256(Buffer.from(file.text, 'utf8')) !== file.sha256) throw sourceError('MALFORMED_RESPONSE');
}
function assertOwnRecords(text, id) {
  for (const line of String(text || '').split('\n').filter(line => line.trim())) {
    let record;
    try { record = JSON.parse(line); } catch { throw sourceError('MALFORMED_SOURCE'); }
    if (!record || typeof record !== 'object') throw sourceError('MALFORMED_SOURCE');
    for (const obj of [record, record.params || {}]) {
      if (obj && typeof obj === 'object' && ['session_id', 'sessionId'].some(key => Object.hasOwn(obj, key) && obj[key] !== id)) throw sourceError('FOREIGN_SESSION_ID');
    }
  }
}
// The projected signals.json the snapshot carries for a session (the parent's, U11; a declared child's own, its
// lane's context reading): finite numbers and the file clock only.
function normalizeRemoteSignals(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const out = {};
  for (const key of ['contextTokensUsed', 'contextWindowTokens', 'mtime_ms']) {
    if (typeof value[key] === 'number' && Number.isFinite(value[key])) out[key] = value[key];
  }
  return out.contextTokensUsed != null || out.contextWindowTokens != null ? out : null;
}
// The projected usage.json the snapshot carries for the PARENT session, validated by the same
// projection the local reader uses (lib/live_feed_stats/grok.js projectGrokUsageFile).
function normalizeRemoteUsageCost(value, id) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.sessionId !== id) return null;
  const { projectGrokUsageFile } = require('./live_feed_stats/grok');
  const turns = Number.isSafeInteger(value.lastTurnNumber) ? [{ turnNumber: value.lastTurnNumber, costUsdTicks: value.lastTurnCostUsdTicks }] : [];
  return projectGrokUsageFile({ sessionId: value.sessionId, updatedAt: value.updatedAt,
    session: { costUsdTicks: value.costUsdTicks, turnCount: value.turnCount, modelCalls: value.modelCalls }, turns }, value.mtime_ms);
}
// The parent's updates bookends before its bounded tail (review grok BLOCKER 1): projected records only,
// from a stated floor, or the remote scan's own error. Nothing else is accepted.
const MAX_BOOKEND_RECORDS = 65536; // keep equal to lib/grok_session_tracker.js GROK_BOOKEND_CACHE_MAX_RECORDS
const MAX_BOOKEND_TEXT_BYTES = 1024 * 1024; // keep equal to the remote BOOKEND_MAX and GROK_BOOKEND_TEXT_MAX_BYTES
const MAX_BOOKEND_CACHE_KEYS = 64; // keep equal to GROK_BOOKEND_CACHE_MAX_FILES
const HEX64 = /^[0-9a-f]{64}$/;
function validBookendRecord(r) {
  return !!r && typeof r === 'object' && !Array.isArray(r) && !!r.params && typeof r.params === 'object'
    && !!r.params.update && typeof r.params.update === 'object' && GROK_BOOKEND_UPDATES.includes(r.params.update.sessionUpdate);
}
/**
 * Review delta M-A: fold one snapshot's incremental bookend scan into this watch's cached scan. The remote host
 * scanned [from, scanned_to) from the cursor it was sent (or from 0). Returns the bookends the snapshot serves
 * ({floor_ms, records} once the scan reaches the window start, else an error: completion unknown) and the next
 * cache entry (null drops it: the next snapshot rescans from 0).
 *
 * Review delta NEW-3: a scan over the cap (on the host, or here once the cached records exceed it) leaves a
 * sticky marker `{identity, floor_ms, size, capped:true}` instead of dropping the cache. It is sent back as the
 * cursor, and the host answers SOURCE_CAP again without scanning until the file identity changes, the file
 * shrinks or the floor rises. Completion stays unknown meanwhile.
 */
function cappedMarker(identity, floorMs, size) {
  return { identity, floor_ms: floorMs, size, capped: true };
}
function mergeBookends(file, entry) {
  const b = file.bookends;
  const failed = (code, reset) => ({ final: { error: { code } }, next: reset ? null : entry });
  if (!b || typeof b !== 'object' || Array.isArray(b) || file.start === 0) throw sourceError('MALFORMED_RESPONSE');
  if (b.error !== undefined) {
    if (typeof b.error?.code !== 'string' || !/^[A-Z][A-Z0-9_]*$/.test(b.error.code)) throw sourceError('MALFORMED_RESPONSE');
    if (b.capped !== undefined) {
      const c = b.capped;
      if (b.error.code !== 'SOURCE_CAP' || !c || typeof c !== 'object' || c.identity !== file.identity || !Number.isFinite(c.floor_ms)
          || c.floor_ms < 0 || !Number.isSafeInteger(c.size) || c.size <= 0 || c.size > file.size) throw sourceError('MALFORMED_RESPONSE');
      return { final: { error: { code: 'SOURCE_CAP' } }, next: cappedMarker(c.identity, c.floor_ms, c.size) };
    }
    return failed(b.error.code, b.reset === true);
  }
  if (b.identity !== file.identity || !Number.isSafeInteger(b.from) || !Number.isSafeInteger(b.scanned_to) || b.from < 0
      || b.scanned_to < b.from || b.scanned_to > file.start || !HEX64.test(b.guard || '') || !Number.isFinite(b.floor_ms) || b.floor_ms < 0
      || typeof b.complete !== 'boolean' || !Array.isArray(b.records) || b.records.length > MAX_BOOKEND_RECORDS || !b.records.every(validBookendRecord)
      || !Array.isArray(b.known_spawns)) throw sourceError('MALFORMED_RESPONSE');
  let records;
  if (b.from === 0) records = b.records;
  else if (entry && entry.identity === b.identity && entry.scanned_to === b.from && entry.floor_ms <= b.floor_ms) records = entry.records.concat(b.records);
  else return failed('SOURCE_TRUNCATED', true);
  records = records.filter(r => { const ms = grokUpdatesRecordMs(r); return !ms || ms >= b.floor_ms; });
  let bytes = 0;
  for (const r of records) bytes += Buffer.byteLength(JSON.stringify(r)) + 1;
  if (records.length > MAX_BOOKEND_RECORDS || bytes > MAX_BOOKEND_TEXT_BYTES) {
    return { final: { error: { code: 'SOURCE_CAP' } }, next: cappedMarker(b.identity, b.floor_ms, file.size) };
  }
  const next = { identity: b.identity, scanned_to: b.scanned_to, guard: b.guard, floor_ms: b.floor_ms, records };
  return { final: b.complete && b.scanned_to === file.start ? { floor_ms: b.floor_ms, records } : { error: { code: 'SOURCE_TRUNCATED' } }, next };
}
function validateBookends(file, name, declaredChild) {
  const b = file.bookends;
  if (name !== 'updates' || declaredChild || file.start === 0 || !b || typeof b !== 'object' || Array.isArray(b)) throw sourceError('MALFORMED_RESPONSE');
  if (b.error !== undefined) {
    if (typeof b.error?.code !== 'string' || Object.keys(b).length !== 1) throw sourceError('MALFORMED_RESPONSE');
    return;
  }
  if (!Number.isFinite(b.floor_ms) || b.floor_ms < 0 || !Array.isArray(b.records) || b.records.length > MAX_BOOKEND_RECORDS
      || b.records.some(r => !r || typeof r !== 'object' || Array.isArray(r) || !r.params || typeof r.params !== 'object'
        || !r.params.update || typeof r.params.update !== 'object' || !GROK_BOOKEND_UPDATES.includes(r.params.update.sessionUpdate))) throw sourceError('MALFORMED_RESPONSE');
}
function assertSessionDir(d, id, root) {
  if (typeof d !== 'string' || !d.startsWith(root+'/') || path.posix.relative(root, d).split('/').length !== 2
      || path.posix.basename(d) !== id || path.posix.normalize(d) !== d) throw sourceError('FOREIGN_SESSION_PATH');
  return d;
}
function normalizeSession(entry, id, root, { declaredChild = false, capturedAtMs = NaN } = {}) {
  if (!entry || entry.session_id !== id) throw sourceError('FOREIGN_SESSION_ID');
  if (entry.error) return entry;
  if (entry.pending_birth === true) {
    // A just-declared child whose session dir does not exist yet: no files, no summary, no evidence.
    const born = entry.spawned_at_ms;
    if (!declaredChild || !Number.isFinite(born) || !Number.isFinite(capturedAtMs)
        || capturedAtMs < born || capturedAtMs - born > CHILD_BIRTH_GRACE_MS) throw sourceError('MALFORMED_RESPONSE');
    return { session_id: id, pending_birth: true, spawned_at_ms: born };
  }
  assertSessionDir(entry.session_dir, id, root);
  // Only a parent-declared child may arrive before its summary.json exists; its identity is then proved by
  // its own events records below (the local grokSessionIdentityMatches rule). Parents and discovery stay strict.
  const pendingSummary = declaredChild && entry.summary === null;
  const summary = pendingSummary ? null : normalizeGrokSummary(entry.summary);
  if (!pendingSummary && summary?.session_id !== id) throw sourceError('FOREIGN_SESSION_ID');
  if (pendingSummary) {
    const events = entry.files?.events;
    validateFile(events);
    if (events.error || !parseJsonlLines(events.text).some(record => record?.session_id === id)) throw sourceError('MISSING_SOURCE');
  }
  for (const name of ['events', 'updates']) {
    const file = entry.files?.[name]; validateFile(file);
    if (file.error) continue;
    // The remote reader already enforced record identity on exactly these complete-line bytes (session()
    // record_identity: any foreign id or unparsable record fails the whole snapshot, stricter than this
    // pass), and validateFile verified their sha256: re-parsing every line here adds nothing but event-loop
    // time on each poll (review grok MEDIUM 4). A window without that digest is still checked here.
    if (file.sha256 === undefined) assertOwnRecords(file.text, id);
    if (file.bookends !== undefined) validateBookends(file, name, declaredChild);
  }
  const out = { ...entry, summary };
  delete out.signals;
  const signals = normalizeRemoteSignals(entry.signals);
  if (signals) out.signals = signals;
  delete out.usage_cost;
  const usageCost = normalizeRemoteUsageCost(entry.usage_cost, id);
  if (usageCost) out.usage_cost = usageCost;
  return out;
}

function decodeEnvelope(raw) {
  const text = String(raw);
  if (Buffer.byteLength(text) > MAX_OUTPUT_BYTES) throw sourceError('SOURCE_OUTPUT_CAP');
  let envelope;
  try { envelope = JSON.parse(text); } catch { throw sourceError('MALFORMED_RESPONSE'); }
  if (envelope?.ok && typeof envelope.deflate === 'string') {
    // A large reply travels deflated; inflate under its own bound and require the stated length.
    let inflated;
    try { inflated = zlib.inflateSync(Buffer.from(envelope.deflate, 'base64'), { maxOutputLength: MAX_DECODED_BYTES }); }
    catch { throw sourceError('SOURCE_OUTPUT_CAP'); }
    if (inflated.length !== envelope.bytes) throw sourceError('MALFORMED_RESPONSE');
    try { envelope = JSON.parse(inflated.toString('utf8')); } catch { throw sourceError('MALFORMED_RESPONSE'); }
    if (!envelope?.ok || typeof envelope.deflate === 'string') throw sourceError('MALFORMED_RESPONSE');
  }
  return envelope;
}

function createRemoteGrokTracker(options = {}) {
  const runSsh = options.runSsh || createSshRunner();
  const timeoutMs = options.timeoutMs || 10000;
  const ttlMs = Number.isFinite(options.ttlMs) ? Math.max(0, options.ttlMs) : DEFAULT_TTL_MS;
  const cache = new Map(), inflight = new Map();
  async function request(args, wait = timeoutMs) {
    const raw = await runSsh(args.host, buildRemoteGrokReadCommand(args), wait);
    const envelope = decodeEnvelope(raw);
    if (!envelope?.ok) throw sourceError(envelope?.error?.code || 'SOURCE_READ_FAILED');
    if (envelope.value?.host !== args.host) throw sourceError('FOREIGN_HOST');
    return envelope.value;
  }
  // One shared reading per key: concurrent callers share the in-flight read, a successful one is reused
  // for `ttl`, and a failed refresh never reuses the previous successful source.
  // `ttl` may be a function of the loaded value (the light re-arm read's quiet-session reuse).
  function shared(key, ttl, load) {
    if (inflight.has(key)) return inflight.get(key);
    const old = cache.get(key);
    if (old && Date.now() - old.at < old.ttl) return old.value;
    cache.delete(key);
    const pending = load().then(value => { cache.set(key, { at: Date.now(), value, ttl: typeof ttl === 'function' ? ttl(value) : ttl }); return value; }).finally(() => inflight.delete(key));
    inflight.set(key, pending);
    return pending;
  }
  const snapshotKey = args => JSON.stringify(['snapshot', args.host, args.session_id, args.session_dir || '', args.bookend_since_ms ?? null]);
  // The bookend floor is the oldest one the shared fold may apply: the watch's first link (hold-v2 work floor,
  // grokWatchWorkSince), never after linked_at.
  const watchSnapshotArgs = wt => ({ ...watchArgs(wt), bookend_since_ms: Date.parse(grokWatchWorkSince(wt)) || 0 });
  // Per watch snapshot key: the parent's bookend scan so far (review delta M-A). Each snapshot sends its cursor
  // (file identity, scanned offset, digest of the 4 KiB before it, floor and the spawns found), so the remote
  // host scans only the bytes after it.
  const bookendCache = new Map();
  async function sharedSnapshot(args) {
    const key = snapshotKey(args);
    return shared(key, ttlMs, () => {
      const entry = bookendCache.get(key) || null;
      let cursor = null;
      if (entry?.capped) cursor = { identity: entry.identity, floor_ms: entry.floor_ms, size: entry.size, capped: true };
      else if (entry) {
        const spawns = entry.records.filter(r => r.params.update.sessionUpdate === 'subagent_spawned');
        if (spawns.length <= 64) cursor = { identity: entry.identity, scanned_to: entry.scanned_to, guard: entry.guard, floor_ms: entry.floor_ms, spawns };
      }
      return request({ ...args, op: 'snapshot', ...(cursor ? { bookend_cursor: cursor } : {}) }).then(value => {
        if (value.session_id !== args.session_id || (args.session_dir && value.session_dir !== args.session_dir)
            || typeof value.sessions_root !== 'string' || !value.sessions_root.startsWith('/')) throw sourceError('FOREIGN_SESSION_PATH');
        const parentFile = value.sessions?.[args.session_id]?.files?.updates;
        let next = entry;
        if (parentFile && !parentFile.error && parentFile.bookends !== undefined) {
          validateFile(parentFile);
          const merged = mergeBookends(parentFile, cursor ? entry : null);
          parentFile.bookends = merged.final; next = merged.next;
        }
        const sessions = {};
        for (const [id, item] of Object.entries(value.sessions || {})) sessions[id] = normalizeSession(item, id, value.sessions_root, { declaredChild: id !== args.session_id, capturedAtMs: value.captured_at_ms });
        if (!sessions[args.session_id] || sessions[args.session_id].session_dir !== value.session_dir) throw sourceError('MISSING_SOURCE');
        bookendCache.delete(key);
        if (next) bookendCache.set(key, next);
        while (bookendCache.size > MAX_BOOKEND_CACHE_KEYS) bookendCache.delete(bookendCache.keys().next().value);
        const out = { ...value, sessions };
        return out;
      });
    });
  }
  // A watch's snapshot carries the parent's updates bookends from its link (review grok BLOCKER 1).
  const snapshot = async wt => sharedSnapshot(watchSnapshotArgs(wt));
  async function readForward(wt, sessionId, kind, offset = 0, maxBytes = MAX_FILE_BYTES) {
    if (!['events', 'updates'].includes(kind) || !Number.isSafeInteger(offset) || offset < 0
        || !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_FILE_BYTES) throw sourceError('INVALID_READ');
    const args = { ...watchArgs(wt), op: 'forward', target_id: assertSessionId(sessionId), file: kind, offset, max_bytes: maxBytes };
    const snap = await snapshot(wt);
    const entry = snap.sessions[sessionId];
    if (entry?.error) throw sourceError(entry.error.code);
    if (entry?.pending_birth) throw sourceError('MISSING_SOURCE');
    // A child the current-turn snapshot does not hold (spawned in an earlier parent turn, e.g. the child a
    // completion-wake turn carries) is read explicitly below; the remote op re-checks the parent's own
    // spawn declaration, path and record identity.
    const file = entry ? entry.files[kind] : null;
    if (entry) {
      fileText(file, false);
      if (offset > file.size) throw sourceError('SOURCE_TRUNCATED');
      const bytes = Buffer.from(file.text);
      if (offset >= file.start && offset <= file.nextOffset) {
        const relative = offset - file.start;
        if (relative > 0 && bytes[relative - 1] !== 10) throw sourceError('INVALID_LINE_OFFSET');
        const available = bytes.subarray(relative, relative + maxBytes);
        const end = available.lastIndexOf(10) + 1;
        if (!end && available.length === maxBytes && offset + maxBytes < file.size) throw sourceError('SOURCE_LINE_CAP');
        const text = available.subarray(0, end).toString('utf8');
        const lines = text.split('\n').filter(line => line.trim());
        // `text` is exactly the consumed bytes [offset, nextOffset), part of a window whose remote
        // digest was verified on arrival (the question lease's running hash consumes it).
        return { records: lines.map(line => JSON.parse(line)), lines, text, offset, nextOffset: offset + end,
          size: file.size, identity: file.identity, mtimeMs: file.mtime_ms,
          // U11: the same snapshot's signals.json projection of this session (parent or declared child) — no extra ssh call.
          signals: entry.signals || null, usage: entry.usage_cost || null };
      }
    }
    // The requested earlier range is outside this bounded snapshot. Read it explicitly over
    // the same SSH route, with parent declaration/path checks still performed remotely.
    const value = await request(args);
    if (value.session_id !== sessionId || value.file !== kind) throw sourceError('FOREIGN_SESSION_ID');
    validateFile(value);
    if (value.start !== offset) throw sourceError('MALFORMED_RESPONSE');
    const lines = value.text.split('\n').filter(line => line.trim());
    return { records: lines.map(line => JSON.parse(line)), lines, text: value.text, offset, nextOffset: value.nextOffset,
      size: value.size, identity: value.identity, mtimeMs: value.mtime_ms };
  }
  async function readSummary(wt, sessionId = wt.session_id) {
    assertSessionId(sessionId);
    const snap = await snapshot(wt);
    const entry = snap.sessions[sessionId];
    if (entry?.error) throw sourceError(entry.error.code);
    if (entry?.pending_birth) throw sourceError('MISSING_SOURCE');
    if (entry) return entry.summary;
    // An earlier-turn child of this parent (completion-wake carry): explicit remote summary read.
    const value = await request({ ...watchArgs(wt), op: 'summary', target_id: sessionId });
    const summary = normalizeGrokSummary(value.summary);
    if (value.session_id !== sessionId || summary?.session_id !== sessionId) throw sourceError('FOREIGN_SESSION_ID');
    return summary;
  }
  return { resolve: async (remote, sid, dir) => sharedSnapshot(remoteArgs(remote, sid, dir)), snapshot, readForward, readSummary };
}

module.exports = { createRemoteGrokTracker, buildRemoteGrokReadCommand, MAX_FILE_BYTES, MAX_TOTAL_BYTES, MAX_CHILDREN, DEFAULT_TTL_MS, DEFAULT_IDLE_TTL_MS,
  TAIL_WINDOW_BYTES, QUESTION_LEASE_MAX_BYTES, HISTORY_MAX_BYTES, DISCOVER_MAX_RUNS };
