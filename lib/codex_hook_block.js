'use strict';

/*
 * codex_hook_block.js — replacing Orchestra's managed hook block in a Codex config.toml without losing
 * what Codex itself wrote there.
 *
 * Orchestra writes its hooks between `# Orchestra Codex hooks begin` and `# Orchestra Codex hooks end`
 * at the end of config.toml. When the user trusts hooks (the codex TUI's "Trust all and continue"), or
 * trusts a folder, Codex appends `[hooks.state."<key>"]` / `[projects."<path>"]` tables at the end of the
 * file, which is inside that region. A reinstall used to replace the whole region, so it deleted the
 * user's hook trust (Codex then asked for review again after every reinstall, and an app-server with no
 * prompt silently skipped the hooks) and any other table Codex had put there (remote host, 2026-10-15).
 *
 * The region's own entries are the `[[hooks.<Event>]]` / `[[hooks.<Event>.hooks]]` array tables Orchestra
 * writes; everything else found inside it is carried out, unchanged and in order, after the new block.
 * The trust hashes stay valid because the hook definitions themselves are unchanged.
 */

const BEGIN = '# Orchestra Codex hooks begin';
const END = '# Orchestra Codex hooks end';
const REGION_RE = /\n?# Orchestra Codex hooks begin\n[\s\S]*?\n# Orchestra Codex hooks end\n?/g;
const OWN_HEADER_RE = /^\[\[hooks\.[A-Za-z]+(?:\.hooks)?\]\]\s*$/;

/** The tables inside one managed region that are not Orchestra's own hook entries, as text. */
function foreignTablesInRegion(region) {
  const lines = region.replace(/^\n/, '').split('\n');
  const kept = [];
  let keep = false;
  for (const line of lines) {
    if (line === BEGIN || line === END) { keep = false; continue; }
    if (line.trimStart().startsWith('[')) keep = !OWN_HEADER_RE.test(line.trim());
    if (keep) kept.push(line);
  }
  return kept.join('\n').replace(/^(?:[ \t]*\n)+|(?:\n[ \t]*)+$/g, '');
}

/** config.toml text with exactly one managed block (`block`), keeping every table Codex wrote inside the old one. */
function upsertCodexHookBlock(raw, block) {
  const text = String(raw || '');
  const carried = [];
  const without = text.replace(REGION_RE, (region) => {
    const foreign = foreignTablesInRegion(region);
    if (foreign) carried.push(foreign);
    return '\n';
  }).replace(/\s+$/g, '');
  const prefix = without ? `${without}\n\n` : '';
  const tail = carried.length ? `\n${carried.join('\n\n')}\n` : '';
  return `${prefix}${block}\n${tail}`;
}

module.exports = { upsertCodexHookBlock, foreignTablesInRegion, BEGIN, END };
