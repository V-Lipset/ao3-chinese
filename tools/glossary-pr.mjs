const glossaryPath = /^glossaries\/(?!\.)[^/\\\u0000-\u001f\u007f]+$/u;
const fields = new Map([
  ['术语表文件', 'file'],
  ['作品原名', 'name'],
  ['译名 / 别名 / 搜索标签', 'aliases'],
  ['译名', 'aliases'],
  ['维护者昵称', 'maintainer'],
  ['反馈联系方式', 'contact'],
  ['Raw 链接', 'rawUrl'],
]);
const fieldLine = /^(?:[-*+]\s+)?(?:\*\*)?([^:：*]+?)\s*(\*\*)?\s*[:：]\s*(.*)$/u;

function isGlossary(file) {
  return typeof file === 'string' && glossaryPath.test(file) && !/\.json$/i.test(file);
}

function fileTitle(path) {
  const base = path.slice('glossaries/'.length).replace(/\.txt$/i, '');
  return base.replace(/_/g, ' ').trim() || base;
}

function markdownLines(body) {
  const lines = body.replace(/<!--[\s\S]*?(?:-->|$)/g, '').split(/\r?\n/);
  let fence = '';
  return lines.filter(line => {
    const marker = line.trimStart().match(/^(`{3,}|~{3,})/u)?.[0];
    if (!fence && marker) {
      fence = marker;
      return false;
    }
    if (fence) {
      if (marker?.startsWith(fence) && line.trim() === marker) fence = '';
      return false;
    }
    return true;
  });
}

function fieldValue(raw = '') {
  const value = raw.trim().replace(/^(`+|\*\*|__|\{|<|["“])\s*(.*?)\s*(?:`+|\*\*|__|\}|>|["”])$/u, '$2').trim();
  return /^(?:例如|eg|e\.g\.)\s*[:：]/iu.test(value) ? '' : value;
}

function readField(lines, index, raw) {
  const inline = fieldValue(raw);
  if (inline) return inline;
  for (let i = index + 1; i < lines.length; i++) {
    const next = lines[i].trim();
    if (!next) continue;
    if (/^[-*+#>]/u.test(next) || fields.has(next.match(fieldLine)?.[1].trim())) break;
    const value = fieldValue(next);
    if (value) return value;
  }
  return '';
}

function parseBody(body) {
  const lines = markdownLines(body);
  const legacy = {};
  const blocks = [];
  let entry = legacy;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (/^#{5,6}\s+术语表条目(?:\s+.*)?$/u.test(line)) {
      entry = {};
      blocks.push(entry);
    } else if (/^#{1,6}\s|^---$/u.test(line)) {
      entry = legacy;
    } else {
      const field = line.match(fieldLine);
      const key = fields.get(field?.[1].trim());
      if (!key || Object.hasOwn(entry, key)) continue;
      const raw = !field[2] && /^(?:[-*+]\s+)?\*\*/u.test(line)
        ? field[3].replace(/^\*\*\s*/u, '') : field[3];
      entry[key] = readField(lines, i, raw);
    }
  }
  return {
    legacy,
    blocks,
    normalizeTitle: lines.some(line => /^\s*- \[[xX]\] (?:在线术语表提交|新增在线术语表|更新已有在线术语表)\s*$/u.test(line)),
    consent: lines.some(line => /^\s*- \[[xX]\] 同意收录至 AO3 Translator 官方在线术语库\s*$/u.test(line)),
  };
}

export function planGlossaryPr(files, body = '') {
  const parsed = parseBody(body);
  const changes = [...new Map(files
    .filter(file => isGlossary(file.filename) && file.status !== 'removed')
    .map(file => [file.filename, file])).values()];
  changes.sort((a, b) => a.filename < b.filename ? -1 : Number(a.filename > b.filename));
  const entries = changes.map(file => ({
    path: file.filename,
    added: file.status === 'added' || file.status === 'renamed' && !isGlossary(file.previous_filename),
    name: fileTitle(file.filename),
  }));
  const paths = new Set(entries.map(entry => entry.path));
  const byPath = new Map();
  const notices = [];
  for (const block of parsed.blocks) {
    if (!block.file && !Object.values(block).some(Boolean)) continue;
    if (!block.file) {
      notices.push('有术语表条目未填写文件名。请在「术语表文件」字段填写本次提交中的文件名。');
      continue;
    }
    const file = block.file.startsWith('glossaries/') ? block.file : 'glossaries/' + block.file;
    if (!paths.has(file)) {
      notices.push('术语表条目中的文件名与本次提交的文件不一致。请核对「术语表文件」字段。');
      continue;
    }
    const matches = byPath.get(file) ?? [];
    matches.push(block);
    byPath.set(file, matches);
  }

  const legacyName = parsed.legacy.name;
  const hasBlocks = parsed.blocks.some(block => Object.values(block).some(Boolean));
  const legacyMatches = !hasBlocks && legacyName
    ? entries.filter(entry => entry.name.toLowerCase() === legacyName.toLowerCase()) : [];
  const candidates = entries.length === 1 ? entries : legacyMatches;
  const legacyEntry = !hasBlocks && candidates.length === 1 ? candidates[0] : undefined;
  for (const entry of entries) {
    const matches = byPath.get(entry.path) ?? [];
    const metadata = matches.length === 1 ? matches[0] : entry === legacyEntry ? parsed.legacy : {};
    if (matches.length > 1) notices.push('同一个术语表文件对应多个条目。请为每个文件保留一个条目。');
    if (entry.added && !metadata.name) {
      notices.push('部分新增术语表缺少可对应的作品原名，收录时会使用文件名。请按文件填写术语表条目。');
    }
    entry.name = metadata.name || entry.name;
    entry.aliases = metadata.aliases || '';
    entry.maintainer = metadata.maintainer || '';
    entry.contact = metadata.contact || '';
    entry.rawUrl = metadata.rawUrl || '';
  }
  const prefix = entries.every(entry => entry.added) ? '新增'
    : entries.some(entry => entry.added) ? '新增与更新' : '更新';
  const names = entries.slice(0, 2).map(entry => entry.name).join('、');
  const title = entries.length ? `${prefix} ${names} ${entries.length > 2 ? '等多个术语表' : '术语表'}` : '';
  return {
    entries,
    title: title.length <= 256 ? title : prefix + '在线术语表',
    normalizeTitle: parsed.normalizeTitle,
    notices: [...new Set(notices)],
    consent: parsed.consent,
  };
}

function urlValue(raw, kind) {
  const value = raw.trim();
  if (!/^(?:https?):\/\/[^\s()<>\[\]]+$/iu.test(value)) return '';
  try {
    const url = new URL(value);
    if (url.username || url.password) return '';
    if (kind === 'raw' && url.protocol !== 'https:') return '';
    return url.href.replaceAll('(', '%28').replaceAll(')', '%29');
  } catch {
    return '';
  }
}

function rawFileIdentity(rawUrl) {
  try {
    const url = new URL(rawUrl);
    const parts = url.pathname.slice(1).split('/').map(decodeURIComponent);
    if (!parts[0] || !parts[1]) return undefined;
    const isRawHost = url.hostname === 'raw.githubusercontent.com';
    const isGithubFile = url.hostname === 'github.com' && ['blob', 'raw'].includes(parts[2]);
    if (!isRawHost && !isGithubFile) return undefined;
    const path = parts.slice(-2).join('/');
    if (parts.length < (isRawHost ? 5 : 6) || !isGlossary(path)) return undefined;
    return {
      repository: parts.slice(0, 2).join('/').toLowerCase(),
      path,
      raw: isRawHost || parts[2] === 'raw',
      ref: parts.slice(isRawHost ? 2 : 3, -2).join('/'),
    };
  } catch {
    return undefined;
  }
}

function repositoryKey(repository) {
  const parts = typeof repository === 'string' ? repository.trim().split('/') : [];
  return parts.length === 2 && parts.every(Boolean) ? parts.join('/').toLowerCase() : '';
}

function encodePath(value) {
  return String(value).split('/').map(encodeURIComponent).join('/').replaceAll('(', '%28').replaceAll(')', '%29');
}

function wikiLink(entry, repository, branch, archiveRepository) {
  const fileName = entry.path.slice('glossaries/'.length);
  const encoded = encodePath(fileName);
  const rawUrl = urlValue(entry.rawUrl, 'raw');
  const identity = rawFileIdentity(rawUrl);
  const sourceKey = repositoryKey(repository);
  const archiveKey = repositoryKey(archiveRepository);
  if (identity?.raw && identity.path === entry.path && (!archiveKey || sourceKey === archiveKey || identity.repository !== archiveKey)) return rawUrl;
  return 'https://raw.githubusercontent.com/' + repository + '/refs/heads/' + encodePath(branch || 'main') + '/glossaries/' + encoded;
}

function wikiSections(content) {
  const starts = Array.from(content.matchAll(/^###\s+.*$/gm), match => match.index);
  return starts.map((start, index) => {
    const end = starts[index + 1] ?? content.length;
    const text = content.slice(start, end);
    const identities = [];
    for (const match of text.matchAll(/https?:\/\/[^\s<>()[\]{}]+/g)) {
      const identity = rawFileIdentity(match[0]);
      if (!identity) continue;
      identities.push({ ...identity, url: match[0] });
    }
    return {
      start,
      end,
      text,
      identities,
    };
  });
}

function matchingFiles(section, repositories, path) {
  return section.identities.filter(file => file.path === path && repositories.has(file.repository));
}

function removeSection(content, section) {
  const before = content.slice(0, section.start).replace(/\n+$/u, '');
  const after = content.slice(section.end).replace(/^\n+/u, '');
  if (before && after) return before + '\n\n' + after;
  return before ? before + '\n' : after;
}

export function addGlossariesToWiki(content, plan, repository, author, readGlossary, options = {}) {
  const added = [];
  const updated = [];
  const removed = [];
  if (!plan.consent) return { content, added, updated, removed };
  const archiveRepository = repositoryKey(repository);
  const sourceRepository = options.sourceRepository || repository;
  const sourceBranch = options.sourceBranch || 'main';
  const sourceKey = repositoryKey(sourceRepository);

  for (const entry of plan.entries) {
    if (!entry.path.endsWith('.txt')) continue;
    const rawUrl = wikiLink(entry, sourceRepository, sourceBranch, repository);
    const desired = rawFileIdentity(rawUrl);
    if (!desired) continue;
    const repositories = new Set([archiveRepository, sourceKey, desired.repository].filter(Boolean));
    const sections = wikiSections(content);
    const candidates = sections
      .map(section => ({ section, matches: matchingFiles(section, repositories, entry.path) }))
      .filter(candidate => candidate.matches.length > 0);
    const preferred = candidates.find(candidate => candidate.matches.some(file => file.repository === desired.repository))
      ?? candidates.find(candidate => candidate.matches.some(file => file.repository === sourceKey))
      ?? candidates[0];

    if (!preferred) {
      if (!entry.added) continue;
      const source = readGlossary(entry.path);
      if (typeof source !== 'string') continue;
      const maintainer = entry.maintainer || source.match(/^\s*(?:\/\/)?\s*(?:维护者|maintainer)\s*[:：]\s*([^\r\n,，]+)/imu)?.[1].trim() || author;
      const contact = entry.contact || source.match(/^\s*(?:\/\/)?\s*(?:反馈方式|联系方式|feedback|contact)\s*[:：]\s*([^\r\n,，]+)/imu)?.[1].trim() || '';
      const contactUrl = /^[^\s@()[\]<>]+@[^\s@()[\]<>]+\.[^\s@()[\]<>]+$/u.test(contact) ? 'mailto:' + contact
        : /^@[\w-]+$/u.test(contact) ? 'https://github.com/' + contact.slice(1)
          : urlValue(contact) || 'https://github.com/' + encodeURIComponent(author);
      const section = [
        '### ' + entry.name,
        entry.aliases && '* 译名：' + entry.aliases,
        '* 链接：[' + rawUrl + '](' + rawUrl + ')',
        '* 维护者：[' + (maintainer || '社区贡献者').replace(/[\[\]]/g, '') + '](' + contactUrl + ')',
      ].filter(Boolean).join('\n');
      content = content.trimEnd() + '\n\n' + section + '\n';
      added.push(entry.name);
      continue;
    }

    const hasDesired = preferred.matches.some(file => file.repository === desired.repository
      && file.raw && [desired.ref, sourceBranch, 'refs/heads/' + sourceBranch].includes(file.ref));
    if (!hasDesired) {
      let sectionText = preferred.section.text;
      for (const file of preferred.matches) sectionText = sectionText.replaceAll(file.url, rawUrl);
      content = content.slice(0, preferred.section.start) + sectionText + content.slice(preferred.section.end);
      updated.push(entry.name);
    }

    let currentSections = wikiSections(content);
    let keepIndex = currentSections.findIndex(section => matchingFiles(section, new Set([desired.repository]), entry.path).length > 0);
    if (keepIndex < 0) {
      keepIndex = currentSections.findIndex(section => matchingFiles(section, new Set([sourceKey]), entry.path).length > 0);
    }
    const duplicates = currentSections
      .map((section, index) => ({ section, index }))
      .filter(({ section, index }) => index !== keepIndex && matchingFiles(section, repositories, entry.path).length > 0)
      .reverse();
    if (duplicates.length) {
      for (const { section } of duplicates) content = removeSection(content, section);
      removed.push(entry.name);
    }
  }
  return { content, added, updated, removed };
}
