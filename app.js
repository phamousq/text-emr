// =============================================================================
// Text-based EMR — app.js
// Single-file vanilla JS application. No framework, no build step.
// All state is in memory. The site has no persistence layer by design.
// =============================================================================

(() => {
  'use strict';

  // ---------------------------------------------------------------------------
  // 1. CONSTANTS — pattern tables for the flagging parser
  // ---------------------------------------------------------------------------

  const BED_CODE_RE = /^[A-Za-z]{1,3}\d+\b/;              // CTU6, C1, D4, Ctu2
  const CONSULT_RE = /,\s*consult\s*,|\b\.?cs\.?\b|@consult/i;
  const FOLLOWUP_RE = /\.up\b|@follow-?up\b|@fu\b/i;
  const HANDOFF_RE = /#hand\s*off\b|#handoff\b/i;
  const HISTORY_RE = /#history\b/i;
  const AT_TAG_RE = /@([a-z][a-z0-9_-]*)/gi;
  const HASH_TAG_RE = /#([a-z][a-z0-9_-]*)/gi;

  const RESERVED_FLAGS = new Set(['consult', 'cs', 'up', 'fu', 'follow-up', 'followup', 'history', 'handoff', 'hand-off']);
  const BUILTIN_TABS = ['Rounds', 'Consults', 'Follow-ups', 'Hand off', 'All to-dos'];

  /**
   * Documentation shown at the top of the Rounds tab. Auto-generated from app
   * behavior; update this when adding/removing features.
   */
  const HOW_TO_USE = [
    {
      heading: 'What this is',
      body: 'A minimal text-based EMR for clinical notes and to-do tracking. ' +
            'The page is ephemeral — close the tab and your in-progress notes are gone. ' +
            'Use Export JSON or Export Markdown to save, Import to restore.',
    },
    {
      heading: 'Keyboard shortcuts',
      body: 'Enter — new line\n' +
            'Tab / Shift+Tab — indent / outdent\n' +
            'Cmd/Ctrl + Enter — toggle done\n' +
            'Cmd/Ctrl + E — export menu',
    },
    {
      heading: 'Inline syntax',
      body: '`, consult,`  or  `.CS`  or  `@consult` — flag a line as a consult (Consults tab)\n' +
            '`.up`  or  `@follow-up`  or  `@fu` — flag as follow-up (Follow-ups tab), auto-creates a paired result line\n' +
            '`#hand off` — flag as handoff (Hand off tab)\n' +
            '`#history` — mark as historical (no tab, excluded from All to-dos)\n' +
            '`@<anything>` — push to a tab named `<anything>` (created on first use)\n' +
            '`#<anything>` — same, dynamic tab\n' +
            'Line starting with bed code (e.g. `CTU6`, `C1`, `D4`) — becomes a patient section header',
    },
    {
      heading: 'Tabs',
      body: 'Rounds — full document, all lines\n' +
            'Consults — only lines flagged as consults\n' +
            'Follow-ups — only lines flagged as follow-ups\n' +
            'Hand off — only handoff lines\n' +
            'All to-dos — every undone non-historical line, grouped by patient\n' +
            '`<dynamic>` — any tab created by an `@<keyword>` or `#<keyword>` use',
    },
    {
      heading: 'Bed-group headers',
      body: 'Cross-cutting tabs (everything except Rounds) show a synced bed header above each patient\'s group. ' +
            'The header shows the full bed-section text from Rounds. Click on it to edit — changes propagate to Rounds automatically.',
    },
    {
      heading: 'Folding',
      body: 'Click the chevron on the left of any line to fold its children. ' +
            'Use Fold all / Expand all in the topbar to collapse or expand every parent at once. ' +
            'Fold state is preserved in JSON exports.',
    },
    {
      heading: 'Hover for timestamps',
      body: 'Each line carries created_at and updated_at (and completed_at once it\'s checked off). ' +
            'Hover any line to see them. Completed lines also show a `✓ MM/DD HH:MM` badge on the right.',
    },
    {
      heading: 'Done state',
      body: 'Click the outlined box on the right of any line to toggle done. ' +
            'Done lines keep full opacity, get a soft blue background, and strike-through in the accent color. ' +
            'Top-level lines (indent 0) have no checkbox — they\'re structural parents, not tasks.',
    },
    {
      heading: 'Privacy',
      body: 'No server-side storage, no cookies, no analytics, no localStorage. ' +
            'Closing the tab discards the document. Export before closing.',
    },
  ];

  // ---------------------------------------------------------------------------
  // 2. STATE — the entire in-memory document model
  // ---------------------------------------------------------------------------

  /**
   * @typedef {Object} Line
   * @property {string} id           — UUID
   * @property {string} text         — raw line text (markers preserved)
   * @property {number} indent       — 0 = top-level
   * @property {string} created_at   — ISO timestamp
   * @property {string} updated_at   — ISO timestamp
   * @property {boolean} done
   * @property {boolean} is_pair_result — true if this is the auto-created result child of a follow-up
   * @property {string|null} pair_of — id of the follow-up line this is a child of
   */

  /** @type {{ date: string, lines: Line[] }} */
  let doc = {
    date: todayISO(),
    lines: [],
  };

  let activeTab = 'Rounds';
  let nextId = 1;

  // ---------------------------------------------------------------------------
  // 3. UTILITIES
  // ---------------------------------------------------------------------------

  function uuid() {
    return 'l' + (nextId++).toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  }

  function nowISO() {
    return new Date().toISOString();
  }

  function todayISO() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  function escapeHTML(s) {
    return s.replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[c]);
  }

  /**
   * Compute flags for a line based on its text.
   * Returns the parsed flags object + the list of dynamic @-tab and #-tab names.
   */
  function parseFlags(text) {
    const flags = {
      consult: false,
      followup: false,
      handoff: false,
      history: false,
      atTabs: [],   // dynamic @<keyword> tabs (excluding reserved ones)
      hashTabs: [], // dynamic #<keyword> tabs (excluding reserved ones)
    };

    if (CONSULT_RE.test(text)) flags.consult = true;
    if (FOLLOWUP_RE.test(text)) flags.followup = true;
    if (HANDOFF_RE.test(text)) flags.handoff = true;
    if (HISTORY_RE.test(text)) flags.history = true;

    // @<keyword> — dynamic tabs
    for (const m of text.matchAll(AT_TAG_RE)) {
      const kw = m[1].toLowerCase();
      if (!RESERVED_FLAGS.has(kw) && !flags.atTabs.includes(kw)) {
        flags.atTabs.push(kw);
      }
    }

    // #<keyword> — dynamic tabs
    for (const m of text.matchAll(HASH_TAG_RE)) {
      const kw = m[1].toLowerCase();
      // skip the special-purpose ones already handled
      if (kw === 'hand' || kw === 'history') continue;
      if (!RESERVED_FLAGS.has(kw) && !flags.hashTabs.includes(kw)) {
        flags.hashTabs.push(kw);
      }
    }

    return flags;
  }

  function isBedHeader(text) {
    return BED_CODE_RE.test(text.trimStart());
  }

  // ---------------------------------------------------------------------------
  // 4. DOCUMENT OPERATIONS
  // ---------------------------------------------------------------------------

  function newLine(text = '', indent = 0, opts = {}) {
    return {
      id: uuid(),
      text,
      indent,
      created_at: nowISO(),
      updated_at: nowISO(),
      done: false,
      completed_at: null, // set when done flips true; cleared when flipped back
      is_pair_result: !!opts.is_pair_result,
      pair_of: opts.pair_of || null,
      bed_context: null, // populated by recomputeBedContexts(); nearest preceding bed-code header
      folded: !!opts.folded, // when true, children are hidden under this parent
    };
  }

  function insertLineAt(index, line) {
    doc.lines.splice(index, 0, line);
    recomputeBedContexts();
  }

  function appendBlankLine() {
    const line = newLine('', 0);
    doc.lines.push(line);
    recomputeBedContexts();
    return line;
  }

  function updateLineText(id, text) {
    const line = doc.lines.find((l) => l.id === id);
    if (!line) return;
    const trimmed = text;
    line.text = trimmed;
    line.updated_at = nowISO();
    recomputeBedContexts();

    // If this line newly triggers a follow-up flag and isn't already paired, create the pair.
    const flags = parseFlags(trimmed);
    if (flags.followup && !line.is_pair_result && !hasResultPair(id)) {
      const resultLine = newLine('↳ result', line.indent + 1, {
        is_pair_result: true,
        pair_of: id,
      });
      const idx = doc.lines.indexOf(line);
      insertLineAt(idx + 1, resultLine);
    }
  }

  /**
   * Walk doc.lines top-down and assign each line.bed_context to the bed code of
   * the nearest preceding line whose text matches the bed-code regex. A bed
   * header itself clears the context (sets null). Result child lines inherit
   * the parent's context. This is called after every mutation.
   */
  function recomputeBedContexts() {
    let current = null;
    for (const line of doc.lines) {
      // Pair-result children inherit the parent's context without recomputing.
      if (line.is_pair_result && line.pair_of) {
        const parent = doc.lines.find((l) => l.id === line.pair_of);
        line.bed_context = parent ? parent.bed_context : current;
        continue;
      }
      const m = /^([A-Za-z]{1,3}\d+)\b/.exec(line.text.trimStart());
      if (m) {
        current = m[1]; // normalize to the matched prefix
        line.bed_context = null; // a bed header has no context itself
      } else {
        line.bed_context = current;
      }
    }
  }

  function findResultPair(lineId) {
    return doc.lines.find((l) => l.pair_of === lineId);
  }

  function toggleDone(id) {
    const line = doc.lines.find((l) => l.id === id);
    if (!line) return;
    line.done = !line.done;
    line.completed_at = line.done ? nowISO() : null;
    line.updated_at = nowISO();
    // Toggle the pair result together
    if (line.is_pair_result && line.pair_of) {
      const parent = doc.lines.find((l) => l.id === line.pair_of);
      if (parent) {
        parent.done = line.done;
        parent.completed_at = line.completed_at;
      }
    } else {
      const pair = findResultPair(id);
      if (pair) {
        pair.done = line.done;
        pair.completed_at = line.completed_at;
      }
    }
  }

  function indentLine(id, delta) {
    const idx = doc.lines.findIndex((l) => l.id === id);
    if (idx === -1) return;
    const line = doc.lines[idx];
    const newIndent = Math.max(0, Math.min(8, line.indent + delta));
    if (newIndent === line.indent) return;
    // Don't allow indenting more than the previous line's indent + 1
    if (idx > 0) {
      const prev = doc.lines[idx - 1];
      if (newIndent > prev.indent + 1) return;
    }
    line.indent = newIndent;
    line.updated_at = nowISO();
  }

  function deleteLine(id) {
    const idx = doc.lines.findIndex((l) => l.id === id);
    if (idx === -1) return;
    // Don't allow deleting a pair-result line directly — clear pair_of first
    const line = doc.lines[idx];
    if (line.is_pair_result) return;
    // Remove the line and any pair result together
    doc.lines.splice(idx, 1);
    const pair = findResultPair(id);
    if (pair) {
      const pairIdx = doc.lines.findIndex((l) => l.id === pair.id);
      if (pairIdx !== -1) doc.lines.splice(pairIdx, 1);
    }
    recomputeBedContexts();
  }

  function toggleFold(id) {
    const line = doc.lines.find((l) => l.id === id);
    if (!line) return;
    line.folded = !line.folded;
    line.updated_at = nowISO();
  }

  function foldAll() {
    // Fold every parent (indent=0) that has at least one child.
    const parentIds = new Set();
    for (let i = 0; i < doc.lines.length; i++) {
      const line = doc.lines[i];
      if (line.indent === 0 && i + 1 < doc.lines.length && doc.lines[i + 1].indent > 0) {
        parentIds.add(line.id);
      }
    }
    for (const line of doc.lines) {
      if (parentIds.has(line.id)) line.folded = true;
    }
  }

  function expandAll() {
    for (const line of doc.lines) line.folded = false;
  }

  /**
   * Given the lines for the current tab, return a filtered array with descendant
   * lines of any folded parent removed. Cross-cutting tabs (Consults etc.) see
   * the same fold state — folding in Rounds collapses in every tab.
   */
  function applyFolding(lines) {
    /** @type {Line[]} */
    const out = [];
    // Stack of (indent, isFolded) for ancestor tracking
    let stack = [];
    for (const line of lines) {
      // Pop stack entries whose indent is >= the current line
      while (stack.length && stack[stack.length - 1].indent >= line.indent) stack.pop();
      // If any ancestor on the stack is folded, hide this line
      if (stack.some((s) => s.folded)) continue;
      out.push(line);
      // Push this line onto the stack so its children can be checked against it
      stack.push({ indent: line.indent, folded: !!line.folded });
    }
    return out;
  }

  /**
   * Count direct + transitive descendants of the given line id in doc.lines.
   * Used to show "N hidden" on a folded parent.
   */
  function countHiddenDescendants(lineId) {
    const idx = doc.lines.findIndex((l) => l.id === lineId);
    if (idx === -1) return 0;
    const parentIndent = doc.lines[idx].indent;
    let count = 0;
    for (let i = idx + 1; i < doc.lines.length; i++) {
      const line = doc.lines[i];
      if (line.indent <= parentIndent) break;
      count++;
    }
    return count;
  }

  function clearDoc() {
    doc = { date: todayISO(), lines: [] };
    nextId = 1;
  }

  function loadDoc(newDoc) {
    doc = {
      date: newDoc.date || todayISO(),
      lines: (newDoc.lines || []).map((l) => ({
        id: l.id || uuid(),
        text: l.text || '',
        indent: l.indent || 0,
        created_at: l.created_at || nowISO(),
        updated_at: l.updated_at || nowISO(),
        done: !!l.done,
        completed_at: l.completed_at || null,
        is_pair_result: !!l.is_pair_result,
        pair_of: l.pair_of || null,
        folded: !!l.folded,
      })),
    };
    // recompute nextId past imported ids
    for (const l of doc.lines) {
      const m = /^l(\d+)/.exec(l.id);
      if (m) nextId = Math.max(nextId, parseInt(m[1], 36) + 1);
    }
    recomputeBedContexts();
  }

  function sanitizeLineForExport(line) {
    // Strip transient tracking fields that are not part of the user-facing model.
    const { _wasFollowup, ...rest } = line;
    return rest;
  }

  // ---------------------------------------------------------------------------
  // 5. TAB COMPUTATION
  // ---------------------------------------------------------------------------

  function getTabs() {
    /** @type {Map<string, number>} */
    const tabs = new Map();

    // Built-in tabs — always present
    tabs.set('Rounds', doc.lines.length);
    tabs.set('Consults', 0);
    tabs.set('Follow-ups', 0);
    tabs.set('Hand off', 0);
    tabs.set('All to-dos', 0);

    let consultCount = 0, followupCount = 0, handoffCount = 0, todoCount = 0;
    const dynamicTabs = new Map();

    for (const line of doc.lines) {
      if (!line.text.trim()) continue; // skip empty
      const flags = parseFlags(line.text);
      if (flags.consult) consultCount++;
      if (flags.followup) followupCount++;
      if (flags.handoff) handoffCount++;
      const flags2 = parseFlags(line.text);
      if (!flags2.history && !line.done) todoCount++;

      for (const t of flags.atTabs) {
        dynamicTabs.set('@' + t, (dynamicTabs.get('@' + t) || 0) + 1);
      }
      for (const t of flags.hashTabs) {
        dynamicTabs.set('#' + t, (dynamicTabs.get('#' + t) || 0) + 1);
      }
    }

    tabs.set('Consults', consultCount);
    tabs.set('Follow-ups', followupCount);
    tabs.set('Hand off', handoffCount);
    tabs.set('All to-dos', todoCount);

    // Sort dynamic tabs alphabetically
    const sorted = Array.from(dynamicTabs.entries()).sort((a, b) => a[0].localeCompare(b[0]));
    for (const [name, count] of sorted) tabs.set(name, count);

    return tabs;
  }

  function linesForTab(tabName) {
    if (tabName === 'Rounds') return doc.lines;

    if (tabName === 'Consults') return doc.lines.filter((l) => l.text.trim() && parseFlags(l.text).consult);
    if (tabName === 'Follow-ups') return doc.lines.filter((l) => l.text.trim() && parseFlags(l.text).followup);
    if (tabName === 'Hand off') return doc.lines.filter((l) => l.text.trim() && parseFlags(l.text).handoff);
    if (tabName === 'All to-dos') return doc.lines.filter((l) => l.text.trim() && !l.done && !parseFlags(l.text).history);

    if (tabName.startsWith('@')) {
      const kw = tabName.slice(1).toLowerCase();
      return doc.lines.filter((l) => {
        if (!l.text.trim()) return false;
        const flags = parseFlags(l.text);
        return flags.atTabs.includes(kw);
      });
    }
    if (tabName.startsWith('#')) {
      const kw = tabName.slice(1).toLowerCase();
      return doc.lines.filter((l) => {
        if (!l.text.trim()) return false;
        const flags = parseFlags(l.text);
        return flags.hashTabs.includes(kw);
      });
    }
    return [];
  }

  // ---------------------------------------------------------------------------
  // 6. RENDERING
  // ---------------------------------------------------------------------------

  const $editor = document.getElementById('editor');
  const $tabbar = document.getElementById('tabbar');
  const $dateInput = document.getElementById('date-input');
  const $lineCount = document.getElementById('line-count');
  const $importFile = document.getElementById('import-file');

  function render() {
    renderTabs();
    renderEditor();
    renderStatus();
  }

  function renderTabs() {
    const tabs = getTabs();
    $tabbar.innerHTML = '';
    // Built-in tabs first
    for (const name of BUILTIN_TABS) {
      const count = tabs.get(name) || 0;
      $tabbar.appendChild(makeTab(name, count, false));
    }
    // Dynamic tabs
    for (const [name, count] of tabs) {
      if (!BUILTIN_TABS.includes(name)) {
        $tabbar.appendChild(makeTab(name, count, true));
      }
    }
  }

  function makeTab(name, count, dynamic) {
    const btn = document.createElement('button');
    btn.className = 'tab' + (dynamic ? ' dynamic' : '') + (name === activeTab ? ' active' : '');
    btn.dataset.tab = name;
    btn.innerHTML = `<span class="tab-name">${escapeHTML(name)}</span><span class="tab-count">${count}</span>`;
    btn.addEventListener('click', () => {
      activeTab = name;
      render();
    });
    return btn;
  }

  /**
   * Render the "How to use" documentation block. Lives only at the top of the
   * Rounds tab. Non-editable, non-exportable, non-counted as a line.
   */
  function renderHowToUse() {
    const wrap = document.createElement('div');
    wrap.className = 'how-to-use';
    const head = document.createElement('div');
    head.className = 'how-to-use-head';
    head.textContent = 'How to use this app';
    wrap.appendChild(head);
    for (const section of HOW_TO_USE) {
      const sec = document.createElement('div');
      sec.className = 'how-to-use-section';
      const h = document.createElement('h4');
      h.textContent = section.heading;
      sec.appendChild(h);
      const b = document.createElement('div');
      b.className = 'how-to-use-body';
      // Body may contain newlines — render each as a paragraph
      for (const para of section.body.split('\n')) {
        const p = document.createElement('div');
        // Inline backtick code spans
        p.innerHTML = para.replace(/`([^`]+)`/g, '<code>$1</code>');
        b.appendChild(p);
      }
      sec.appendChild(b);
      wrap.appendChild(sec);
    }
    return wrap;
  }

  function renderEditor() {
    $editor.innerHTML = '';

    // Auto-spawn a single empty line on a fresh canvas so the user has somewhere to type.
    if (doc.lines.length === 0) {
      const seed = appendBlankLine();
      const node = renderLine(seed);
      node.classList.add('is-seed');
      $editor.appendChild(node);
      // Focus the seed line
      setTimeout(() => {
        const el = node.querySelector('.line-content');
        if (el) el.focus();
      }, 0);
      return;
    }

    const lines = applyFolding(linesForTab(activeTab));

    if (lines.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.innerHTML = `Nothing tagged with <code>${escapeHTML(activeTab)}</code> in this document yet. Switch to <strong>Rounds</strong> to see all lines.`;
      $editor.appendChild(empty);
      return;
    }

    if (activeTab === 'Rounds') {
      for (const line of lines) {
        $editor.appendChild(renderLine(line));
      }
      return;
    }

    // Cross-cutting tabs: group lines by bed_context, emit a synced bed header per group.
    // The header shows the full bed-section line text (e.g. "C2 White, duodenal perf s/p repair")
    // so users can read who the patient is without leaving the tab.
    const groups = groupLinesByBed(lines);
    for (const group of groups) {
      $editor.appendChild(renderBedHeader(group.headerLine, group.lines.length));
      for (const line of group.lines) {
        $editor.appendChild(renderLine(line));
      }
    }
  }

  /**
   * Group lines by bed_context. Lines without a bed context go into an "_orphan_" group
   * rendered with a muted header. Within each group, preserve document order.
   */
  function groupLinesByBed(lines) {
    /** @type {Map<string, { headerLine: Line|null, lines: Line[] }>} */
    const groups = new Map();
    for (const line of lines) {
      const key = line.bed_context || '__orphan__';
      if (!groups.has(key)) {
        groups.set(key, { headerLine: line.bed_context ? findBedHeaderLine(line.bed_context) : null, lines: [] });
      }
      groups.get(key).lines.push(line);
    }
    // Stable insertion order matching document order
    const order = [];
    for (const line of doc.lines) {
      if (!line.text.trim()) continue;
      const key = line.bed_context || '__orphan__';
      if (groups.has(key) && !order.includes(key)) order.push(key);
    }
    // Append any remaining groups (defensive)
    for (const key of groups.keys()) if (!order.includes(key)) order.push(key);
    return order.map((k) => ({ key: k, ...groups.get(k) }));
  }

  /**
   * Find the bed-header line in doc.lines that established this bed context.
   * Returns the matching line object (for use as a header source), or a synthesized stub.
   */
  function findBedHeaderLine(bedCode) {
    for (const line of doc.lines) {
      if (isBedHeader(line.text)) {
        const m = /^([A-Za-z]{1,3}\d+)\b/.exec(line.text.trimStart());
        if (m && m[1] === bedCode) return line;
      }
    }
    // Bed was deleted but children remain — synthesize a stub.
    return { id: '__synth__', text: bedCode, indent: 0, is_synth: true };
  }

  /**
   * Render a synced bed header above a group of lines in a cross-cutting tab.
   * The header shows the full bed-section text from the Rounds view, kept in sync
   * automatically (we render it via renderLine so live edits propagate).
   */
  function renderBedHeader(bedLine, childCount) {
    const wrap = document.createElement('div');
    wrap.className = 'bed-group-header';
    const label = document.createElement('span');
    label.className = 'bed-group-label';
    label.textContent = `${childCount} line${childCount === 1 ? '' : 's'}`;
    const node = renderLine(bedLine);
    node.classList.add('is-bed-synced');
    // Hide the toggle button on synced headers — they're read-only context here.
    const toggle = node.querySelector('.line-toggle');
    if (toggle) toggle.style.visibility = 'hidden';
    wrap.appendChild(node);
    wrap.appendChild(label);
    return wrap;
  }

  function renderLine(line) {
    const tpl = document.getElementById('line-template');
    const node = tpl.content.firstElementChild.cloneNode(true);
    node.dataset.lineId = line.id;
    node.style.paddingLeft = `${8 + line.indent * 20}px`;

    const content = node.querySelector('.line-content');
    content.textContent = line.text;
    content.dataset.placeholder = 'type a line…';
    if (line.is_synth) {
      content.setAttribute('contenteditable', 'false');
      content.title = 'Original bed header was deleted; this is a synthesized stub.';
    }

    const flags = parseFlags(line.text);
    if (flags.consult) node.classList.add('is-consult');
    if (flags.followup) node.classList.add('is-followup');
    if (flags.handoff) node.classList.add('is-handoff');
    if (flags.history) node.classList.add('is-history');
    if (line.done) node.classList.add('is-done');
    if (isBedHeader(line.text)) node.classList.add('is-bed');
    if (line.is_pair_result) node.classList.add('line-result-placeholder');

    // Bed badge: removed in cross-cutting tabs — the bed now appears as a synced header
    // above each group (see renderEditor / renderBedHeader).
    const flagHost = node.querySelector('.line-flags');

    // Render flag badges
    if (flags.consult) flagHost.appendChild(makeBadge('consult'));
    if (flags.followup) flagHost.appendChild(makeBadge('followup'));
    if (flags.handoff) flagHost.appendChild(makeBadge('handoff'));
    if (flags.history) flagHost.appendChild(makeBadge('history'));
    for (const t of flags.atTabs) flagHost.appendChild(makeBadge('@' + t));
    for (const t of flags.hashTabs) flagHost.appendChild(makeBadge('#' + t));

    // Completed-at badge: appears once the line is toggled done.
    if (line.done && line.completed_at) {
      flagHost.appendChild(makeBadge('✓ ' + fmtCompact(line.completed_at), 'completed-at'));
    }

    // Hover tooltip: shows created, updated, and (if done) completed timestamps.
    const tipLines = [`created ${fmtFull(line.created_at)}`, `updated ${fmtFull(line.updated_at)}`];
    if (line.done && line.completed_at) tipLines.push(`completed ${fmtFull(line.completed_at)}`);
    node.title = tipLines.join('\n');

    // Toggle button: hidden on top-level (indent=0) lines — those are structural
    // parents, not actionable to-dos. Cmd/Ctrl+Enter still toggles for keyboard users.
    const toggle = node.querySelector('.line-toggle');
    if (line.indent === 0) {
      toggle.style.visibility = 'hidden';
    }
    toggle.addEventListener('click', (e) => {
      e.preventDefault();
      if (line.indent === 0) return; // defensive
      toggleDone(line.id);
      render();
    });

    // Fold button: only meaningful on lines that have children. We render it on
    // every line but show a different glyph based on whether it's a parent.
    const fold = node.querySelector('.line-fold');
    if (line.folded) {
      fold.classList.add('is-folded');
      const hiddenCount = countHiddenDescendants(line.id);
      if (hiddenCount > 0) fold.setAttribute('data-hidden-count', ` ${hiddenCount} hidden`);
    }
    fold.addEventListener('click', (e) => {
      e.preventDefault();
      toggleFold(line.id);
      render();
    });

    // Edit handling
    content.addEventListener('input', () => {
      updateLineText(line.id, content.textContent);
      // Re-render only flags/badges, not the whole editor (avoids losing cursor)
      node.className = 'line' + (line.done ? ' is-done' : '');
      node.style.paddingLeft = `${8 + line.indent * 20}px`;
      if (isBedHeader(content.textContent)) node.classList.add('is-bed');
      if (flags.consult) node.classList.add('is-consult');
      if (flags.followup) node.classList.add('is-followup');
      if (flags.handoff) node.classList.add('is-handoff');
      if (flags.history) node.classList.add('is-history');
      if (line.is_pair_result) node.classList.add('line-result-placeholder');

      flagHost.innerHTML = '';
      const f = parseFlags(content.textContent);
      if (activeTab !== 'Rounds' && line.bed_context && !isBedHeader(content.textContent)) {
        flagHost.appendChild(makeBadge(line.bed_context, 'bed'));
      }
      if (f.consult) flagHost.appendChild(makeBadge('consult'));
      if (f.followup) flagHost.appendChild(makeBadge('followup'));
      if (f.handoff) flagHost.appendChild(makeBadge('handoff'));
      if (f.history) flagHost.appendChild(makeBadge('history'));
      for (const t of f.atTabs) flagHost.appendChild(makeBadge('@' + t));
      for (const t of f.hashTabs) flagHost.appendChild(makeBadge('#' + t));

      // If a follow-up was just typed and we need to insert a result pair, do it once
      handleFollowupPairInsertion(line, content.textContent);

      // Update tab bar counts (don't re-render editor — would lose focus)
      renderTabs();
      renderStatus();
    });

    // Keyboard handling
    content.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        const idx = doc.lines.findIndex((l) => l.id === line.id);
        const newLineObj = newLine('', line.indent, {});
        insertLineAt(idx + 1, newLineObj);
        render();
        // Focus the new line
        setTimeout(() => {
          const el = $editor.querySelector(`[data-line-id="${newLineObj.id}"] .line-content`);
          if (el) {
            el.focus();
            placeCaretAtStart(el);
          }
        }, 0);
      } else if (e.key === 'Tab') {
        e.preventDefault();
        indentLine(line.id, e.shiftKey ? -1 : 1);
        render();
        // Restore focus
        setTimeout(() => {
          const el = $editor.querySelector(`[data-line-id="${line.id}"] .line-content`);
          if (el) el.focus();
        }, 0);
      } else if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault();
        toggleDone(line.id);
        render();
      } else if (e.key === 'Backspace' && content.textContent === '' && !line.is_pair_result) {
        e.preventDefault();
        deleteLine(line.id);
        render();
        // Focus previous line
        setTimeout(() => {
          const prev = $editor.querySelector('.line:last-of-type .line-content');
          if (prev) {
            prev.focus();
            placeCaretAtEnd(prev);
          }
        }, 0);
      } else if ((e.metaKey || e.ctrlKey) && e.key === 'e') {
        e.preventDefault();
        exportMarkdown();
      }
    });

    return node;
  }

  function handleFollowupPairInsertion(line, text) {
    const flags = parseFlags(text);
    const wasFollowup = line._wasFollowup || false;
    if (flags.followup && !wasFollowup && !line.is_pair_result && !hasResultPair(line.id)) {
      const resultLine = newLine('↳ result', line.indent + 1, {
        is_pair_result: true,
        pair_of: line.id,
      });
      const idx = doc.lines.indexOf(line);
      insertLineAt(idx + 1, resultLine);
      line._wasFollowup = true;
      // Don't re-render — we want to preserve the user's cursor. But the next line should exist.
      // We add it silently; subsequent operations will see it.
    }
    line._wasFollowup = flags.followup;
  }

  function makeBadge(label, category) {
    const b = document.createElement('span');
    const cat = category || (label.startsWith('@') ? 'at-tab'
      : label.startsWith('#') ? 'hash-tab'
      : label);
    b.className = 'flag-badge ' + cat.replace(/-/g, '');
    b.classList.add(cat);
    b.textContent = label;
    return b;
  }

  function placeCaretAtStart(el) {
    const range = document.createRange();
    range.selectNodeContents(el);
    range.collapse(true);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  }

  function placeCaretAtEnd(el) {
    const range = document.createRange();
    range.selectNodeContents(el);
    range.collapse(false);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  }

  /**
   * Format an ISO timestamp as "MM/DD HH:MM" (compact, locale-agnostic).
   * Returns "—" for null/invalid.
   */
  function fmtCompact(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '—';
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  /**
   * Format an ISO timestamp as a longer human-readable string for tooltips.
   */
  function fmtFull(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '—';
    return d.toLocaleString();
  }

  function renderStatus() {
    const nonEmpty = doc.lines.filter((l) => l.text.trim()).length;
    $lineCount.textContent = `${nonEmpty} line${nonEmpty === 1 ? '' : 's'} · ${doc.lines.length} total`;
    $dateInput.value = doc.date;
  }

  // ---------------------------------------------------------------------------
  // 7. EXPORT / IMPORT
  // ---------------------------------------------------------------------------

  function exportJSON() {
    const payload = {
      version: 1,
      date: doc.date,
      exported_at: nowISO(),
      lines: doc.lines.map(sanitizeLineForExport),
    };
    download(JSON.stringify(payload, null, 2), `emr-${doc.date}.json`, 'application/json');
  }

  function exportMarkdown() {
    const lines = doc.lines.map((l) => {
      const indent = '  '.repeat(l.indent);
      const box = l.done ? '[x]' : '[ ]';
      const flags = parseFlags(l.text);
      const tagMarkers = [];
      if (flags.consult) tagMarkers.push('🩺consult');
      if (flags.followup) tagMarkers.push('🔁followup');
      if (flags.handoff) tagMarkers.push('🤝handoff');
      if (flags.history) tagMarkers.push('📜history');
      const tagStr = tagMarkers.length ? ' ' + tagMarkers.join(' ') : '';
      return `${indent}- ${box} ${l.text}${tagStr}`;
    });
    const header = `# EMR — ${doc.date}\n\n`;
    const md = header + lines.join('\n') + '\n';
    download(md, `emr-${doc.date}.md`, 'text/markdown');
  }

  function download(content, filename, mime) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function importFile(file) {
    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        const text = e.target.result;
        if (file.name.endsWith('.json') || text.trimStart().startsWith('{')) {
          const parsed = JSON.parse(text);
          if (parsed && Array.isArray(parsed.lines)) {
            loadDoc(parsed);
          } else {
            alert('JSON file is not a valid EMR document.');
            return;
          }
        } else {
          // Treat as markdown — reconstruct lines from leading spaces + dash + box
          const lines = text.split('\n').map(parseMarkdownLine).filter((l) => l !== null);
          const newDoc = { date: todayISO(), lines };
          loadDoc(newDoc);
        }
        render();
      } catch (err) {
        alert('Import failed: ' + err.message);
      }
    };
    reader.readAsText(file);
  }

  function parseMarkdownLine(line) {
    // Match: optional indent (2 spaces per level), "- ", optional "[x]"/"[ ]", rest
    const m = /^(\s*)- \[( |x)\] (.*)$/.exec(line);
    if (!m) return null;
    const indentSpaces = m[1].length;
    const indent = Math.floor(indentSpaces / 2);
    let text = m[3];
    // Strip the inline emoji markers we added
    text = text.replace(/\s*(🩺consult|🔁followup|🤝handoff|📜history)\s*/g, ' ').trim();
    return {
      id: uuid(),
      text,
      indent,
      created_at: nowISO(),
      updated_at: nowISO(),
      done: m[2] === 'x',
      is_pair_result: text.startsWith('↳'),
      pair_of: null,
    };
  }

  // ---------------------------------------------------------------------------
  // 8. WIRING
  // ---------------------------------------------------------------------------

  document.getElementById('export-json-btn').addEventListener('click', exportJSON);
  document.getElementById('export-md-btn').addEventListener('click', exportMarkdown);
  document.getElementById('import-btn').addEventListener('click', () => $importFile.click());
  $importFile.addEventListener('change', (e) => {
    const f = e.target.files[0];
    if (f) importFile(f);
    e.target.value = '';
  });
  document.getElementById('fold-all-btn').addEventListener('click', () => {
    foldAll();
    render();
  });
  document.getElementById('expand-all-btn').addEventListener('click', () => {
    expandAll();
    render();
  });
  $dateInput.addEventListener('change', (e) => {
    doc.date = e.target.value;
    renderStatus();
  });

  // ---------------------------------------------------------------------------
  // 9. BOOT
  // ---------------------------------------------------------------------------

  // Initial render — show empty state. No starter content.
  render();
})();