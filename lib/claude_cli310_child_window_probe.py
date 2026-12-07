#!/usr/bin/env python3
"""Optional local Claude CLI child status-line input."""
import ctypes, base64, hashlib, json, os, pathlib, re, socket, stat, subprocess, sys, time, uuid

CONTRACT = 'claude-cli310-subagent-statusline-packet-v1'
MAX = 262144
NATIVE_BUILD = re.compile(r'[A-Za-z0-9][A-Za-z0-9.+_-]{0,127}')
CLAUDE_SIGNER = (
    b'identifier "com.anthropic.claude-code" and anchor apple generic '
    b'and certificate 1[field.1.2.840.113635.100.6.2.6] '
    b'and certificate leaf[field.1.2.840.113635.100.6.1.13] '
    b'and certificate leaf[subject.OU] = Q6L2SF6YDW'
)

def system_mono_ns():
    # macOS Python <3.10 monotonic_ns() is relative to each Python process.
    # CLOCK_MONOTONIC_RAW is the kernel-wide clock shared by callback/read processes.
    return time.clock_gettime_ns(time.CLOCK_MONOTONIC_RAW)

def need(value, message='child window source unavailable'):
    if not value:
        raise ValueError(message)

def digest(value):
    return hashlib.sha256(value).hexdigest()

def root():
    return pathlib.Path(os.environ.get('ORCHESTRA_CLI310_STATUSLINE_ROOT', str(pathlib.Path.home()/'.orchestra/claude-cli310-statusline'))).absolute()

def signature(s):
    return [str(x) for x in [s.st_dev, s.st_ino, s.st_size, s.st_mode, s.st_uid, s.st_gid, s.st_nlink, s.st_mtime_ns, s.st_ctime_ns]]

def read_file(p, maximum=MAX, *, verify=None):
    p = pathlib.Path(p)
    need(p.is_absolute() and p.resolve() == p)
    fd = os.open(p, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        a = os.fstat(fd)
        need(stat.S_ISREG(a.st_mode) and a.st_uid == os.getuid() and a.st_nlink == 1 and not a.st_mode & 0o022 and 0 < a.st_size <= maximum)
        parts, count = [], 0
        while count < a.st_size:
            part = os.read(fd, min(65536, a.st_size-count))
            need(part)
            parts.append(part); count += len(part)
        data = b''.join(parts)
        stamp = signature(a)
        need(stamp == signature(os.fstat(fd)) == signature(os.lstat(p)))
        if verify is not None:
            verify(p, fd, a)
            need(p.resolve() == p and stamp == signature(os.fstat(fd)) == signature(os.lstat(p)),
                 'mapped-image-changed-during-signature-check')
        return {'path': str(p), 'signature': stamp, 'bytes': len(data), 'sha256': digest(data)}, data
    finally:
        os.close(fd)

def command(args):
    p = subprocess.run(args, capture_output=True, text=True, timeout=2, env={'LC_ALL':'C', 'TZ':'UTC'})
    need(p.returncode == 0 and len(p.stdout) <= MAX, 'os-command-status-or-bound')
    return p.stdout

def process_identity(pid):
    need(type(pid) is int and pid > 1 and sys.platform == 'darwin', 'process-platform-or-pid')
    line = command(['/bin/ps','-ww','-p',str(pid),'-o','pid=,ppid=,uid=,lstart=']).strip()
    m = re.fullmatch(r'(\d+)\s+(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})', line)
    need(m and int(m[1]) == pid, 'process-identity-shape')
    return {'pid':int(m[1]), 'ppid':int(m[2]), 'uid':int(m[3]), 'start':re.sub(r'\s+',' ',m[4])}

def executable_path(pid):
    need(sys.platform == 'darwin', 'pidpath-platform')
    try:
        library = ctypes.CDLL('/usr/lib/libproc.dylib', use_errno=True)
        function = library.proc_pidpath
    except (OSError,AttributeError):
        raise ValueError('pidpath-library-unavailable')
    function.argtypes = [ctypes.c_int,ctypes.c_void_p,ctypes.c_uint32]
    function.restype = ctypes.c_int
    buffer = ctypes.create_string_buffer(4096)
    count = function(pid,buffer,len(buffer))
    need(0 < count < len(buffer) and 0 < len(buffer.value) < len(buffer), 'pidpath-unavailable-or-bound')
    value = buffer.value.decode('utf-8',errors='strict')
    p = pathlib.Path(value)
    need(p.is_absolute() and p.resolve() == p and not any(c in value for c in ['\x00','\r','\n']), 'pidpath-not-canonical')
    return value

def process(pid):
    # comm/argv are mutable titles. Only kernel executable identity is a path.
    before = process_identity(pid)
    image = executable_path(pid)
    after = process_identity(pid)
    need(before == after and image == executable_path(pid), 'process-identity-changed')
    return {**after, 'executable':image}

def require_native_signer(fd):
    need(sys.platform == 'darwin', 'code-signing-platform')
    base = '/System/Library/Frameworks/'
    cf = ctypes.CDLL(base+'CoreFoundation.framework/CoreFoundation')
    sec = ctypes.CDLL(base+'Security.framework/Security')
    pointer = ctypes.c_void_p
    status, flags = ctypes.c_int32, ctypes.c_uint32
    cf.CFURLCreateFromFileSystemRepresentation.argtypes = [pointer, ctypes.c_char_p, ctypes.c_long, ctypes.c_bool]
    cf.CFURLCreateFromFileSystemRepresentation.restype = pointer
    cf.CFStringCreateWithCString.argtypes = [pointer, ctypes.c_char_p, ctypes.c_uint32]
    cf.CFStringCreateWithCString.restype = pointer
    cf.CFRelease.argtypes = [pointer]
    cf.CFRelease.restype = None
    sec.SecStaticCodeCreateWithPath.argtypes = [pointer, flags, ctypes.POINTER(pointer)]
    sec.SecStaticCodeCreateWithPath.restype = status
    sec.SecRequirementCreateWithString.argtypes = [pointer, flags, ctypes.POINTER(pointer)]
    sec.SecRequirementCreateWithString.restype = status
    sec.SecStaticCodeCheckValidity.argtypes = [pointer, flags, pointer]
    sec.SecStaticCodeCheckValidity.restype = status
    url, requirement_text = None, None
    code, requirement = pointer(), pointer()
    try:
        # Apple Security opens a duplicate of this descriptor. A renamed
        # parent directory or replacement pathname cannot supply its image.
        name = os.fsencode(f'/dev/fd/{fd}')
        url = cf.CFURLCreateFromFileSystemRepresentation(None, name, len(name), False)
        requirement_text = cf.CFStringCreateWithCString(None, CLAUDE_SIGNER, 0x08000100)  # UTF-8
        need(url and requirement_text, 'code-signing-input')
        need(sec.SecStaticCodeCreateWithPath(url, 0, ctypes.byref(code)) == 0, 'code-signing-image')
        need(sec.SecRequirementCreateWithString(requirement_text, 0, ctypes.byref(requirement)) == 0,
             'code-signing-requirement')
        # kSecCSCheckAllArchitectures | kSecCSStrictValidate | kSecCSNoNetworkAccess
        strict_offline = (1 << 0) | (1 << 4) | (1 << 29)
        need(sec.SecStaticCodeCheckValidity(code, strict_offline, requirement) == 0, 'code-signing-publisher')
    finally:
        for ref in (requirement.value, code.value, requirement_text, url):
            if ref:
                cf.CFRelease(ref)

def require_mapping(p, cwd, image, info, *, require_cwd=True):
    rows = command(['/usr/sbin/lsof','-a','-p',str(p['pid']),'-d','txt,cwd','-FftDin']).splitlines()
    files, item = [], None
    for line in rows:
        if line.startswith('f'):
            item = {'fd':line[1:]}; files.append(item)
        elif item is not None and line[:1] in ['t','D','i','n']:
            item[line[0]] = line[1:]
    matches = [x for x in files if x.get('fd') == 'txt' and x.get('t') == 'REG' and x.get('n') == str(image)]
    need(len(matches) == 1 and int(matches[0]['i']) == info.st_ino and int(matches[0]['D'],0) == info.st_dev,
         'process-mapped-image-changed')
    need(not require_cwd or any(x.get('fd') == 'cwd' and x.get('t') == 'DIR' and x.get('n') == cwd for x in files),
         'process-mapped-cwd-changed')

def mapped_native(p, cwd):
    def verify(image, fd, info):
        # Keep the opened file stable through validation and prove that the
        # same process maps that vnode throughout.
        need(process(p['pid']) == p, 'mapped-process-changed')
        require_mapping(p, cwd, image, info)
        require_native_signer(fd)
        require_mapping(p, cwd, image, info)
        need(process(p['pid']) == p, 'mapped-process-changed')
    info, _ = read_file(p['executable'], 512*1024*1024, verify=verify)
    return info

def registry(p, session, cwd):
    info, raw = read_file(pathlib.Path.home()/'.claude/sessions'/('%s.json' % p['pid']))
    m = json.loads(raw)
    need(isinstance(m,dict), 'native-session-registry-shape')
    fields = ['pid','sessionId','cwd','version','entrypoint','kind','pidDomain','procStart','startedAt']
    version, start = m.get('version'), m.get('procStart')
    need(m.get('pid') == p['pid'] and m.get('sessionId') == session and m.get('cwd') == cwd
         and isinstance(version,str) and NATIVE_BUILD.fullmatch(version)
         and m.get('entrypoint') == 'cli' and m.get('kind') == 'interactive' and m.get('pidDomain') == 'darwin'
         and isinstance(start,str) and re.sub(r'\s+',' ',start) == p['start'] and type(m.get('startedAt')) is int)
    info['metadata'] = {k:m[k] for k in fields}
    return info

def native_ancestor(session, cwd):
    chain, seen, pid = [], set(), os.getpid()
    for _ in range(12):
        p = process(pid)
        need(pid not in seen and p['uid'] == os.getuid())
        chain.append(p); seen.add(pid)
        try:
            reg = registry(p, session, cwd)
        except (ValueError, OSError, KeyError):
            pid = p['ppid']; continue
        image = mapped_native(p, cwd)
        need(registry(p, session, cwd) == reg, 'mapped-process-registry-changed')
        return {'process':p, 'registry':reg, 'image':image}, chain
    raise ValueError('no own native CLI ancestor')

def private_directory(p):
    p.mkdir(parents=True, exist_ok=True, mode=0o700)
    need(p.resolve() == p)
    s = p.lstat()
    need(stat.S_ISDIR(s.st_mode) and s.st_uid == os.getuid() and not s.st_mode & 0o077)

def write_all(fd, data):
    offset = 0
    while offset < len(data):
        count = os.write(fd,data[offset:])
        need(count > 0)
        offset += count

def capture(raw):
    need(0 < len(raw) <= MAX)
    body = json.loads(raw)
    need(isinstance(body,dict), 'native-callback-shape')
    session, cwd = body.get('session_id'), body.get('cwd')
    need(isinstance(session,str) and re.fullmatch(r'[a-f0-9-]{36}',session) and isinstance(cwd,str) and cwd.startswith('/'))
    native, chain = native_ancestor(session, cwd)
    # Native harness callbacks differ from ordinary agent/tool subprocesses.
    need(os.environ.get('CLAUDECODE') == '1', 'channel-claudecode')
    need(os.environ.get('CLAUDE_CODE_CHILD_SESSION') == '1', 'channel-child-session')
    need(os.environ.get('CLAUDE_PID') == str(native['process']['pid']), 'channel-native-pid')
    need(os.environ.get('CLAUDE_CODE_SESSION_ID') == session, 'channel-native-session')
    need(os.environ.get('AI_AGENT') == 'claude-code_' + native['registry']['metadata']['version'].replace('.', '-') + '_harness', 'channel-agent-context')
    channel = {'kind':'native-harness', 'pid':native['process']['pid'], 'session_id':session}
    collector, _ = read_file(pathlib.Path(__file__).resolve(), 65536)
    need(collector['path'] == str(root()/'collector.py'))
    directory = root()/'records'/session
    for p in [root(), root()/'records', directory]:
        private_directory(p)
    need(len(list(directory.iterdir())) < 256, 'capture budget reached')
    mono, wall = system_mono_ns(), time.time_ns()//1000000
    name = directory/('window-%s-%s.json' % (mono, uuid.uuid4().hex))
    fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        s = os.fstat(fd)
        packet = {'contract':CONTRACT, 'receipt':{'wall_ms':wall,'mono_ns':str(mono),'host':socket.gethostname()},
                  'destination':{'path':str(name),'dev':s.st_dev,'ino':s.st_ino}, 'collector':collector,
                  'native':native, 'lineage':chain, 'channel':channel, 'input':{'base64':base64.b64encode(raw).decode(),'sha256':digest(raw),'size':len(raw)}}
        data = (json.dumps(packet,separators=(',',':'))+'\n').encode()
        need(len(data) <= 2*MAX)
        write_all(fd,data); os.fsync(fd)
    except BaseException:
        os.unlink(name); raise
    finally:
        os.close(fd)
    return name

def latest(session):
    directory = root()/'records'/session
    need(directory.resolve() == directory)
    names = list(directory.iterdir()); need(0 < len(names) <= 256)
    need(all(re.fullmatch(r'window-[0-9]+-[a-f0-9]{32}\.json',p.name) for p in names))
    return max(names,key=lambda p:int(p.name.split('-')[1]))

def failure_diagnostic(error):
    allowed = {'command','process_identity','executable_path','process','read_file','registry','require_native_signer','require_mapping','mapped_native','native_ancestor','capture','write_all'}
    trace, frames = error.__traceback__, []
    while trace is not None:
        name = trace.tb_frame.f_code.co_name
        if name in allowed:
            frames.append({'stage':name,'line':trace.tb_lineno})
        trace = trace.tb_next
    return {'stage':frames[-1]['stage'] if frames else 'capture', 'line':frames[-1]['line'] if frames else None,
            'reason':str(error)[:128] if type(error) is ValueError else type(error).__name__,
            'errno':error.errno if isinstance(error,OSError) else None, 'admission':False}

def refusal(raw, error):
    """Keep failed native input as an original, never as a qualified packet."""
    try:
        directory = root()/'refusals'
        private_directory(root()); private_directory(directory)
        need(len(list(directory.iterdir())) < 256)
        name = directory/('refused-%s-%s.json' % (system_mono_ns(),uuid.uuid4().hex))
        data = {'kind':'claude-cli310-statusline-unqualified-original', 'error':type(error).__name__,
                'observed_at_ms':time.time_ns()//1000000, 'diagnostic':failure_diagnostic(error), 'input':{'base64':base64.b64encode(raw).decode(),'size':len(raw),'sha256':digest(raw)}}
        data.update({'complete':len(raw)<=MAX,'truncated':len(raw)>MAX,'maximum_input_bytes':MAX})
        fd = os.open(name,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600)
        try:
            write_all(fd,(json.dumps(data,separators=(',',':'))+'\n').encode())
        finally:
            os.close(fd)
    except (OSError,ValueError):
        pass

def read_current(session, cwd, transcript):
    need(re.fullmatch(r'[a-f0-9-]{36}',session) and transcript.endswith('/'+session+'.jsonl'))
    info, raw = read_file(latest(session), 2*MAX)
    packet = json.loads(raw)
    d = packet['destination']
    need(d == {'path':info['path'],'dev':int(info['signature'][0]),'ino':int(info['signature'][1])} and packet['contract'] == CONTRACT)
    original = packet['native']; p = process(original['process']['pid'])
    need(p == original['process'] and p['uid'] == os.getuid())
    reg, image = registry(p,session,cwd), mapped_native(p,cwd)
    need(reg['metadata'] == original['registry']['metadata'] and image == original['image'])
    need(registry(p, session, cwd) == reg, 'mapped-process-registry-changed')
    collector, _ = read_file(root()/'collector.py',65536)
    need(collector == packet['collector'] and packet['lineage'][-1] == p)
    body = json.loads(base64.b64decode(packet['input']['base64'],validate=True))
    need(body.get('session_id') == session and body.get('cwd') == cwd and body.get('transcript_path') == transcript)
    return {'file':info,'packet':packet,'packet_bytes':{'base64':base64.b64encode(raw).decode(),'sha256':digest(raw),'size':len(raw)},'read_at_ms':time.time_ns()//1000000,'read_mono_ns':str(system_mono_ns())}

def main():
    if sys.argv[1:] == ['capture']:
        # Native decorations are optional: no output or nonzero native status on refusal.
        raw = sys.stdin.buffer.read(MAX+1)
        try:
            capture(raw)
        except (ValueError,OSError,KeyError,TypeError,AttributeError,subprocess.SubprocessError) as error:
            refusal(raw,error)
    elif len(sys.argv) == 3 and sys.argv[1] == 'process':
        print(json.dumps(process(int(sys.argv[2])),separators=(',',':')))
    elif len(sys.argv) == 5 and sys.argv[1] == 'read':
        print(json.dumps(read_current(*sys.argv[2:]),separators=(',',':')))
    else:
        raise ValueError('capture, process pid, or read session cwd transcript required')

if __name__ == '__main__':
    main()
