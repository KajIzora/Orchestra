const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const { latestUserWordsPreviewFromTailText } = require('./transcript_preview');
const { isSummarizerSession, isSummarizerPrompt } = require('./auto_context_sessions');

const DEFAULT_POLL_MS = 2_000;
const TAIL_READ_BYTES = 512 * 1024;
const PREVIEW_TAIL_BYTES = 512 * 1024;
const PREVIEW_MAX_WORDS = 10;
const DEFAULT_MAX_RUNS = 10;

function firstCursorUserPromptFromText(text) {
  for (const line of String(text || '').split('\n')) {
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    if (obj?.role !== 'user') continue;
    const content = obj.message?.content;
    const raw = typeof content === 'string' ? content
      : Array.isArray(content) ? content.map((part) => typeof part?.text === 'string' ? part.text : '').join('\n') : '';
    // Cursor Agent wraps the real first prompt in a timestamp and user_query
    // envelope. The summarizer marker must remain visible to cold discovery
    // after Orchestra restarts, when its in-memory exact-ID set is gone.
    let prompt = raw.trim();
    for (let i = 0; i < 8; i += 1) {
      const prefix = prompt.match(/^<([a-z_][\w-]*)>[\s\S]*?<\/\1>\s*/i);
      if (!prefix || /^user_query$/i.test(prefix[1])) break;
      prompt = prompt.slice(prefix[0].length);
    }
    return prompt.replace(/^<user_query>\s*/i, '').replace(/\s*<\/user_query>\s*$/i, '').trim();
  }
  return '';
}

/**
 * Walk ~/.cursor/projects (each slug) / agent-transcripts / runId / runId.jsonl
 * @returns {Promise<Array<{ run_id: string, transcript_path: string, project_slug: string, mtime_ms: number, user_preview: string }>>}
 */
async function discoverCursorRuns(homeDir = os.homedir(), options = {}) {
  const runs = [];
  const projectsRoot = path.join(homeDir, '.cursor', 'projects');
  const workspaceSlugs =
    options.workspaceSlugs instanceof Set ? options.workspaceSlugs : new Set(options.workspaceSlugs || []);
  const useWorkspaceFilter = workspaceSlugs.size > 0;
  const maxRuns =
    Number.isInteger(options.maxRuns) && options.maxRuns > 0
      ? options.maxRuns
      : Number.POSITIVE_INFINITY;
  if (!fs.existsSync(projectsRoot)) return runs;

  let projectEntries;
  try {
    projectEntries = fs.readdirSync(projectsRoot, { withFileTypes: true });
  } catch {
    return runs;
  }

  for (const proj of projectEntries) {
    if (!proj.isDirectory()) continue;
    if (useWorkspaceFilter && !workspaceSlugs.has(proj.name)) continue;
    const transcriptsDir = path.join(projectsRoot, proj.name, 'agent-transcripts');
    if (!fs.existsSync(transcriptsDir)) continue;

    let runDirs;
    try {
      runDirs = fs.readdirSync(transcriptsDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const runDir of runDirs) {
      if (!runDir.isDirectory()) continue;
      const runId = runDir.name;
      if (isSummarizerSession('cursor', runId)) continue;
      const jsonlPath = path.join(transcriptsDir, runId, `${runId}.jsonl`);
      if (!fs.existsSync(jsonlPath)) continue;
      let st;
      try {
        st = fs.statSync(jsonlPath);
      } catch {
        continue;
      }
      runs.push({
        run_id: runId,
        transcript_path: jsonlPath,
        project_slug: proj.name,
        mtime_ms: st.mtimeMs,
        transcript_size: st.size,
        user_preview: '',
      });
    }
  }

  runs.sort((a, b) => {
    const newestFirst = b.mtime_ms - a.mtime_ms;
    if (newestFirst || options.deterministicNewestFirst !== true) return newestFirst;
    const projectA = String(a.project_slug || '');
    const projectB = String(b.project_slug || '');
    if (projectA !== projectB) return projectA < projectB ? -1 : 1;
    const runA = String(a.run_id || '');
    const runB = String(b.run_id || '');
    return runA === runB ? 0 : runA < runB ? -1 : 1;
  });
  const selected = [];
  const batchSize = Number.isFinite(maxRuns) ? Math.max(1, Math.min(maxRuns, DEFAULT_MAX_RUNS)) : runs.length;
  const previewTailReader =
    typeof options.previewTailReader === 'function' ? options.previewTailReader : readTranscriptTailText;
  for (let offset = 0; offset < runs.length && selected.length < maxRuns; offset += batchSize) {
    const batch = runs.slice(offset, offset + batchSize);
    await Promise.all(batch.map(async (run) => {
      try {
        const tail = await previewTailReader(run.transcript_path, PREVIEW_TAIL_BYTES);
        if (!tail.missing && tail.tailText) {
          if (run.transcript_size <= PREVIEW_TAIL_BYTES
            && isSummarizerPrompt(firstCursorUserPromptFromText(tail.tailText))) run.summarizer_excluded = true;
          run.user_preview = latestUserWordsPreviewFromTailText(tail.tailText, PREVIEW_MAX_WORDS);
        }
      } catch {
        // Keep empty preview on read/parsing errors.
      }
    }));
    selected.push(...batch.filter((run) => !run.summarizer_excluded));
  }
  return selected.slice(0, maxRuns).map(({ transcript_size, summarizer_excluded, ...run }) => run);
}

/**
 * Read tail of transcript as text. If read starts mid-file, drops the first
 * fragment line so remaining lines are whole JSONL records.
 */
async function readTranscriptTailText(transcriptPath, maxBytes = TAIL_READ_BYTES) {
  let st;
  try {
    st = await fsp.stat(transcriptPath);
  } catch (err) {
    if (err.code === 'ENOENT') return { missing: true, mtimeMs: null, tailText: null };
    throw err;
  }
  const size = st.size;
  const start = Math.max(0, size - maxBytes);
  const len = size - start;
  if (len === 0) return { missing: false, mtimeMs: st.mtimeMs, tailText: '' };

  const fh = await fsp.open(transcriptPath, 'r');
  try {
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, start);
    let tailText = buf.toString('utf8');
    if (start > 0 && tailText.length > 0) {
      const nl = tailText.indexOf('\n');
      if (nl !== -1) tailText = tailText.slice(nl + 1);
    }
    return { missing: false, mtimeMs: st.mtimeMs, tailText };
  } finally {
    await fh.close();
  }
}

module.exports = {
  discoverCursorRuns,
  DEFAULT_POLL_MS,
};
