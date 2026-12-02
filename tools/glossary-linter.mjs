#!/usr/bin/env node

/**
 * AO3 Translator 在线术语表智能审查与质检内核
 * 深度对齐《术语表编写指南》与 AOT 客户端离线解析器规则
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const QUOTE_PAIRS = { '"': '"', "'": "'", '“': '”', '‘': '’' };
const ALL_DOUBLE_QUOTES = new Set(['"', '“', '”']);
const ALL_SINGLE_QUOTES = new Set(["'", '‘', '’']);
const TERM_SEPARATOR_RE = /[\s-－﹣—–]+/;
const TRANSLATION_SEPARATOR_RE = /[\s·・]+/;
const RESIDUAL_SEP_RE = /[=＝:：]/;
const BRACKET_DEPTH_MAP = {
  '(': 1, ')': -1, '[': 1, ']': -1, '{': 1, '}': -1,
  '（': 1, '）': -1, '【': 1, '】': -1, '「': 1, '」': -1
};

/**
 * 判断字符串是否被成对的合法引号包裹（支持半角双引号、全角双引号、半角单引号、全角单引号及常见输入法混用）
 */
export function isQuotedString(s) {
  if (!s || typeof s !== 'string') return false;
  const str = s.trim();
  const len = str.length;
  if (len < 2) return false;
  const first = str[0];
  const last = str[len - 1];
  return QUOTE_PAIRS[first] === last ||
    (ALL_DOUBLE_QUOTES.has(first) && ALL_DOUBLE_QUOTES.has(last)) ||
    (ALL_SINGLE_QUOTES.has(first) && ALL_SINGLE_QUOTES.has(last));
}

/**
 * 智能去除字符串首尾对应的一层外层引号（支持各类全角半角成对引号）
 */
export function smartUnquote(s) {
  if (!s || typeof s !== 'string') return '';
  const str = s.trim();
  const len = str.length;
  if (len < 2) return str;
  const first = str[0];
  const last = str[len - 1];
  if (
    QUOTE_PAIRS[first] === last ||
    (ALL_DOUBLE_QUOTES.has(first) && ALL_DOUBLE_QUOTES.has(last)) ||
    (ALL_SINGLE_QUOTES.has(first) && ALL_SINGLE_QUOTES.has(last))
  ) {
    return str.slice(1, -1).trim();
  }
  return str;
}

const SECTION_HEADERS = {
  TERMS: ['terms', '词条'],
  GENERAL_TERMS: ['general terms', '通用词条'],
  FORBIDDEN_TERMS: ['forbidden terms', '禁翻词条'],
  REGEX_TERMS: ['regex', 'regex_terms', '正则表达式']
};

/**
 * 安全解析键值对
 */
export function parseGlossaryKeyValuePair(entry) {
  if (!entry) return null;
  let inQuote = false;
  let expectedCloseQuote = '';
  let splitIndex = -1;
  let separator = '';

  const rawChars = entry.split('');
  for (let i = 0; i < rawChars.length; i++) {
    const char = rawChars[i];
    if (inQuote) {
      if (char === expectedCloseQuote) {
        let nextNonSpaceChar = null;
        for (let k = i + 1; k < rawChars.length; k++) {
          if (!/\s/.test(rawChars[k])) {
            nextNonSpaceChar = rawChars[k];
            break;
          }
        }
        const isSeparator =
          nextNonSpaceChar === ':' ||
          nextNonSpaceChar === '：' ||
          nextNonSpaceChar === '=' ||
          nextNonSpaceChar === '＝';
        if (isSeparator) {
          inQuote = false;
        }
      }
    } else {
      if (QUOTE_PAIRS.hasOwnProperty(char)) {
        inQuote = true;
        expectedCloseQuote = QUOTE_PAIRS[char];
      } else {
        if (char === ':' || char === '：') {
          splitIndex = i;
          separator = ':';
          break;
        }
        if (char === '=' || char === '＝') {
          splitIndex = i;
          separator = '=';
          break;
        }
      }
    }
  }

  if (splitIndex === -1) return null;
  const key = entry.substring(0, splitIndex).trim();
  const value = entry.substring(splitIndex + 1).trim();
  return { key, value, separator };
}

/**
 * 检测整行被引号包裹的错误写法
 */
export function isWholeLineQuotedWithSeparator(entry) {
  if (!entry || entry.length < 2) return null;
  const first = entry[0];
  const last = entry[entry.length - 1];
  if (typeof QUOTE_PAIRS[first] !== 'string') return null;
  if (QUOTE_PAIRS[first] !== last) return null;
  const inner = entry.slice(1, -1);
  const parsed = parseGlossaryKeyValuePair(inner);
  if (!parsed) return null;
  return { key: first + parsed.key + last, value: parsed.value };
}

/**
 * 译文中是否有残留的顶层未闭合分隔符
 */
export function hasTopLevelResidualSeparator(value) {
  if (!value) return false;
  let depth = 0;
  let inQuote = null;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (inQuote) {
      if (ch === inQuote) inQuote = null;
      continue;
    }
    if (QUOTE_PAIRS[ch]) {
      inQuote = QUOTE_PAIRS[ch];
      continue;
    }
    const delta = BRACKET_DEPTH_MAP[ch];
    if (delta) {
      depth += delta;
      continue;
    }
    if (depth <= 0 && RESIDUAL_SEP_RE.test(ch)) return true;
  }
  return false;
}

/**
 * 版本号大小比较
 */
export function compareVersions(v1, v2) {
  const cleanV1 = String(v1 || '').replace(/[^\d.]/g, '');
  const cleanV2 = String(v2 || '').replace(/[^\d.]/g, '');
  const parts1 = cleanV1.split('.').map(Number);
  const parts2 = cleanV2.split('.').map(Number);
  const len = Math.max(parts1.length, parts2.length);

  for (let i = 0; i < len; i++) {
    const p1 = parts1[i] || 0;
    const p2 = parts2[i] || 0;
    if (p1 > p2) return 1;
    if (p1 < p2) return -1;
  }
  return 0;
}

/**
 * 引号感知分词
 */
export function smartSplit(str, regex) {
  const quoteRe = /["“‘'”’]/;
  if (!quoteRe.test(str)) return str.split(regex);
  const parts = [];
  let current = '';
  let inQuote = false;
  let currentQuote = '';
  for (let i = 0; i < str.length; i++) {
    const char = str[i];
    if (quoteRe.test(char)) {
      if (!inQuote) {
        inQuote = true;
        currentQuote = char;
      } else if (char === currentQuote || (currentQuote === '“' && char === '”') || (currentQuote === '‘' && char === '’')) {
        inQuote = false;
      }
      current += char;
    } else if (!inQuote && regex.test(char)) {
      if (current.trim()) parts.push(current.trim());
      current = '';
    } else {
      current += char;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

export function parseRegexRuleLine(cleanLine) {
  if (!cleanLine) return null;
  let escaped = false;
  let inCharClass = false;
  let parenDepth = 0;
  let braceDepth = 0;
  let lastTopColonIdx = -1;
  let lastTopEqualsIdx = -1;

  for (let i = 0; i < cleanLine.length; i++) {
    const ch = cleanLine[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (inCharClass) {
      if (ch === ']') inCharClass = false;
      continue;
    }
    if (ch === '[') {
      inCharClass = true;
      continue;
    }
    if (ch === '(') {
      parenDepth++;
      continue;
    }
    if (ch === ')') {
      if (parenDepth > 0) parenDepth--;
      continue;
    }
    if (ch === '{') {
      braceDepth++;
      continue;
    }
    if (ch === '}') {
      if (braceDepth > 0) braceDepth--;
      continue;
    }
    if (parenDepth === 0 && braceDepth === 0) {
      if (ch === ':' || ch === '：') {
        lastTopColonIdx = i;
      } else if (ch === '=' || ch === '＝') {
        lastTopEqualsIdx = i;
      }
    }
  }

  if (lastTopColonIdx !== -1) {
    return {
      pattern: cleanLine.slice(0, lastTopColonIdx).trim(),
      replacement: cleanLine.slice(lastTopColonIdx + 1).trim(),
      separator: ':',
      rawSep: cleanLine[lastTopColonIdx]
    };
  }
  if (lastTopEqualsIdx !== -1) {
    return {
      pattern: cleanLine.slice(0, lastTopEqualsIdx).trim(),
      replacement: cleanLine.slice(lastTopEqualsIdx + 1).trim(),
      separator: '=',
      rawSep: cleanLine[lastTopEqualsIdx]
    };
  }

  const colonFallback = cleanLine.match(/^(.+)\s*([:：])\s*(.*)$/s);
  const equalsFallback = cleanLine.match(/^(.+?)\s*([=＝])\s*(.*)$/s);
  if (colonFallback && !(equalsFallback && /\(\?$/.test(colonFallback[1].trim()))) {
    return {
      pattern: colonFallback[1].trim(),
      replacement: colonFallback[3].trim(),
      separator: ':',
      rawSep: colonFallback[2]
    };
  }
  if (equalsFallback) {
    return {
      pattern: equalsFallback[1].trim(),
      replacement: equalsFallback[3].trim(),
      separator: '=',
      rawSep: equalsFallback[2]
    };
  }
  return null;
}

function normalizeRegexFullwidthChars(pattern) {
  let out = '';
  let escaped = false;
  let inCharClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (escaped) {
      out += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      out += ch;
      escaped = true;
      continue;
    }
    if (inCharClass) {
      out += ch;
      if (ch === ']') inCharClass = false;
      continue;
    }
    if (ch === '[') {
      inCharClass = true;
      out += ch;
      continue;
    }
    if (ch === '(' && pattern[i + 1] === '?' && pattern[i + 2] === '：') {
      out += '(?:';
      i += 2;
      continue;
    }
    if (ch === '（') {
      out += '(';
      continue;
    }
    if (ch === '）') {
      out += ')';
      continue;
    }
    if (ch === '｜') {
      out += '|';
      continue;
    }
    out += ch;
  }
  return out;
}

function canCompileRegex(pattern) {
  try {
    new RegExp(pattern);
    return true;
  } catch (e) {
    return false;
  }
}

function analyzeRegexRule(pattern, replacement) {
  const issues = [];
  let compiled = null;

  const hasFullwidthGroupColon = /\(\?[：]/.test(pattern);
  const hasOtherFullwidthMeta = /[（）｜]/.test(pattern);

  try {
    compiled = new RegExp(pattern);
  } catch (e) {
    if (hasFullwidthGroupColon || hasOtherFullwidthMeta) {
      issues.push({ level: 'error', key: 'regex_fullwidth_syntax', title: '正则表达式语法包含全角标点符号，请改用半角' });
    } else if (/^\s*(?:\(\?[imsux-]+\)|\(\?[imsux]+:)/.test(pattern) || /\(\?[imsx]+\)/.test(pattern)) {
      issues.push({ level: 'error', key: 'regex_unsupported_flag', title: '正则表达式包含 JS 不支持的内联修饰符' });
    } else {
      issues.push({ level: 'error', key: 'regex_syntax', title: '正则表达式语法非法' });
    }
  }

  if (hasFullwidthGroupColon && !issues.some(x => x.key === 'regex_fullwidth_syntax')) {
    issues.push({ level: 'error', key: 'regex_fullwidth_syntax', title: '正则表达式语法包含全角标点符号，请改用半角' });
  }

  if (compiled) {
    if (compiled.test('')) {
      issues.push({ level: 'error', key: 'regex_empty_match', title: '正则表达式能匹配空字符串' });
    }
    if (/[\(][^()]*[*+{][^()]*[\)][*+]/.test(pattern)) {
      issues.push({ level: 'error', key: 'regex_redos', title: '正则表达式包含嵌套量词（ReDoS 假死风险）' });
    }
  }

  const metaCounts = inspectRegexGroupsAndCaptures(pattern);
  if (hasMissingCaptureReference(replacement, metaCounts.captureCount, metaCounts.namedGroups)) {
    issues.push({ level: 'error', key: 'regex_capture_mismatch', title: '正则表达式译文引用了不存在的捕获组 `$N`' });
  }

  if (compiled) {
    let strictUOk = true;
    try {
      new RegExp(pattern, 'u');
    } catch (e) {
      strictUOk = false;
    }
    if (!strictUOk || /\\[pP]\{[^}]+\}/.test(pattern)) {
      issues.push({
        level: 'warning',
        key: 'regex_strict_u_compat',
        title: '正则表达式依赖宽松正则语义，在 `u` 严格模式下无法通过校验。建议规范转义字符或核对 `\\p{...}` 兼容性。'
      });
    }
  }

  if (hasRegexBoundarySpace(pattern)) {
    issues.push({
      level: 'warning',
      key: 'regex_boundary_space',
      title: '正则表达式 `\\b` 边界内侧存在多余空格，会导致句首或带标点语境漏匹配。建议去除 `\\b` 紧邻的空格。'
    });
  }

  if (hasNonAsciiWordBoundary(pattern)) {
    issues.push({
      level: 'warning',
      key: 'regex_non_ascii_boundary',
      title: '正则表达式 `\\b` 紧邻重音字母或特殊符号时词界校验会失效。建议移除该侧 `\\b` 或拆分至普通词条区。'
    });
  }

  if (metaCounts.hasEmptyBranch) {
    issues.push({
      level: 'warning',
      key: 'regex_empty_branch',
      title: '正则表达式分支存在空选项。建议检查是否遗漏了变体拼写。'
    });
  }

  if (isPlainLiteralRegex(pattern)) {
    issues.push({
      level: 'warning',
      key: 'regex_unnecessary_literal',
      title: '纯固定词条无需写入正则表达式区，单条正则无法参与批量合并匹配。建议移入「词条」或「通用词条」区以提升性能。'
    });
  }

  return issues;
}

function inspectRegexGroupsAndCaptures(pattern) {
  let escaped = false;
  let inCharClass = false;
  let captureCount = 0;
  const namedGroups = new Set();
  let hasEmptyBranch = false;
  const groupInfoStack = [];

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (escaped) {
      escaped = false;
      if (groupInfoStack.length > 0) groupInfoStack[groupInfoStack.length - 1].hasContent = true;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      if (groupInfoStack.length > 0) groupInfoStack[groupInfoStack.length - 1].hasContent = true;
      continue;
    }
    if (inCharClass) {
      if (ch === ']') inCharClass = false;
      continue;
    }
    if (ch === '[') {
      inCharClass = true;
      if (groupInfoStack.length > 0) groupInfoStack[groupInfoStack.length - 1].hasContent = true;
      continue;
    }
    if (ch === '(') {
      if (groupInfoStack.length > 0) groupInfoStack[groupInfoStack.length - 1].hasContent = true;
      let prefixLen = 0;
      if (pattern[i + 1] === '?') {
        const next = pattern[i + 2];
        if (next === '<' && pattern[i + 3] !== '=' && pattern[i + 3] !== '!') {
          const closeAngle = pattern.indexOf('>', i + 3);
          if (closeAngle !== -1) {
            captureCount++;
            namedGroups.add(pattern.slice(i + 3, closeAngle));
            prefixLen = closeAngle - i;
          }
        } else if (next === ':' || next === '：') {
          prefixLen = 2;
        } else if (next === '=' || next === '!') {
          prefixLen = 2;
        } else if (next === '<' && (pattern[i + 3] === '=' || pattern[i + 3] === '!')) {
          prefixLen = 3;
        }
      } else {
        captureCount++;
      }
      groupInfoStack.push({ hasAlt: false, hasContent: false });
      i += prefixLen;
      continue;
    }
    if (ch === '|') {
      if (groupInfoStack.length > 0) {
        const top = groupInfoStack[groupInfoStack.length - 1];
        if (!top.hasContent) hasEmptyBranch = true;
        top.hasAlt = true;
        top.hasContent = false;
      }
      continue;
    }
    if (ch === ')') {
      if (groupInfoStack.length > 0) {
        const top = groupInfoStack.pop();
        if (top.hasAlt && !top.hasContent) hasEmptyBranch = true;
      }
      continue;
    }
    if (groupInfoStack.length > 0) {
      groupInfoStack[groupInfoStack.length - 1].hasContent = true;
    }
  }

  return { captureCount, namedGroups, hasEmptyBranch };
}

function hasMissingCaptureReference(replacement, captureCount, namedGroups) {
  if (!replacement || !replacement.includes('$')) return false;
  for (let i = 0; i < replacement.length; i++) {
    if (replacement[i] !== '$') continue;
    const next = replacement[i + 1];
    if (next === '$') {
      i++;
      continue;
    }
    if (next >= '1' && next <= '9') {
      let numStr = next;
      if (replacement[i + 2] >= '0' && replacement[i + 2] <= '9') {
        const twoDigit = Number(numStr + replacement[i + 2]);
        if (twoDigit <= captureCount) {
          i += 2;
          continue;
        }
      }
      if (Number(numStr) > captureCount) return true;
      i++;
      continue;
    }
    if (next === '<') {
      const end = replacement.indexOf('>', i + 2);
      if (end !== -1) {
        const gName = replacement.slice(i + 2, end);
        if (!namedGroups.has(gName)) return true;
        i = end;
      }
    }
  }
  return false;
}

function trimRegexBoundarySpaces(pattern) {
  return pattern.replace(/^((?:\(\?[:=!]|\()?\s*\\b)[ \t]+/, '$1').replace(/[ \t]+(\\b(?:\)|[?*+])?\s*)$/, '$1');
}

function hasRegexBoundarySpace(pattern) {
  return /^(?:\(\?[:=!]|\()?\s*\\b[ \t]+/.test(pattern) || /[ \t]+\\b(?:\)|[?*+])?\s*$/.test(pattern);
}

function segmentEndsNonWordChar(segment) {
  if (!segment) return false;
  let last = segment[segment.length - 1];
  if (last === ')') {
    const start = findMatchingGroupStart(segment, segment.length - 1);
    if (start !== -1) {
      const inner = segment.slice(start + 1, -1).replace(/^\?(?:[:：]|[=!<]=?)/, '');
      const branches = splitTopLevelAlternatives(inner);
      return branches.some(b => segmentEndsNonWordChar(b));
    }
  }
  if (last === ']') return /[^\x00-\x7F]/.test(segment);
  if (last === '?' || last === '*' || last === '+') {
    return segmentEndsNonWordChar(segment.slice(0, -1));
  }
  return !/[A-Za-z0-9_]/.test(last);
}

function segmentStartsNonWordChar(segment) {
  if (!segment) return false;
  let first = segment[0];
  if (first === '(') {
    const end = findMatchingGroupEnd(segment, 0);
    if (end !== -1) {
      const inner = segment.slice(1, end).replace(/^\?(?:[:：]|[=!<]=?)/, '');
      const branches = splitTopLevelAlternatives(inner);
      return branches.some(b => segmentStartsNonWordChar(b));
    }
  }
  if (first === '[') return /[^\x00-\x7F]/.test(segment);
  return !/[A-Za-z0-9_\\]/.test(first);
}

function findMatchingGroupStart(str, closeIdx) {
  let depth = 0;
  for (let i = closeIdx; i >= 0; i--) {
    if (i > 0 && str[i - 1] === '\\') {
      i--;
      continue;
    }
    if (str[i] === ')') depth++;
    else if (str[i] === '(') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function findMatchingGroupEnd(str, openIdx) {
  let depth = 0;
  let inCharClass = false;
  let escaped = false;
  for (let i = openIdx; i < str.length; i++) {
    const ch = str[i];
    if (escaped) { escaped = false; continue; }
    if (ch === '\\') { escaped = true; continue; }
    if (inCharClass) { if (ch === ']') inCharClass = false; continue; }
    if (ch === '[') { inCharClass = true; continue; }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitTopLevelAlternatives(str) {
  const parts = [];
  let cur = '';
  let depth = 0;
  let inCharClass = false;
  let escaped = false;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (escaped) { cur += ch; escaped = false; continue; }
    if (ch === '\\') { cur += ch; escaped = true; continue; }
    if (inCharClass) { cur += ch; if (ch === ']') inCharClass = false; continue; }
    if (ch === '[') { inCharClass = true; cur += ch; continue; }
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    if (depth === 0 && ch === '|') {
      parts.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  parts.push(cur);
  return parts;
}

function fixRegexLine(rawLine, mode) {
  const leadingIndent = (rawLine.match(/^([ \t]*)/) || ['', ''])[1];
  const cleanLine = rawLine.trim().replace(/[,，]$/, '');
  const parsed = parseRegexRuleLine(cleanLine);
  if (!parsed || !parsed.pattern) {
    return `${leadingIndent}${cleanLine}`;
  }

  let fixedPattern = parsed.pattern;
  const fixedVal = parsed.replacement.replace(/[,，]$/, '');
  const sep = parsed.separator === '=' ? '：' : (parsed.rawSep === ':' ? ': ' : '：');

  const normalizedMeta = normalizeRegexFullwidthChars(fixedPattern);
  if (normalizedMeta !== fixedPattern && (!canCompileRegex(fixedPattern) || /\(\?[：]/.test(fixedPattern)) && canCompileRegex(normalizedMeta)) {
    fixedPattern = normalizedMeta;
  }

  if (mode === 'recommended' && hasRegexBoundarySpace(fixedPattern)) {
    const trimmedBoundary = trimRegexBoundarySpaces(fixedPattern);
    if (canCompileRegex(trimmedBoundary)) {
      fixedPattern = trimmedBoundary;
    }
  }

  return `${leadingIndent}${fixedPattern}${sep}${fixedVal}`;
}

function parseTermFallbackWithInternalQuotes(workingLine) {
  if (!/[\'‘’"“”]/.test(workingLine)) return null;
  const cIdx = workingLine.indexOf('：') !== -1 ? workingLine.indexOf('：') : workingLine.indexOf(':');
  const eIdx = workingLine.indexOf('=') !== -1 ? workingLine.indexOf('=') : workingLine.indexOf('＝');
  let sepIdx = -1;
  if (cIdx !== -1 && eIdx !== -1) sepIdx = Math.min(cIdx, eIdx);
  else sepIdx = cIdx !== -1 ? cIdx : eIdx;
  if (sepIdx === -1) return null;
  const rawK = workingLine.substring(0, sepIdx).trim();
  const sep = workingLine[sepIdx];
  const rawV = workingLine.substring(sepIdx + 1).trim();
  const fixedLine = isQuotedString(rawK) ? `${rawK}${sep}${rawV}` : `"${rawK}"${sep}${rawV}`;
  const parsed = parseGlossaryKeyValuePair(fixedLine);
  return parsed ? { fixedLine, parsed } : null;
}

function hasNonAsciiWordBoundary(pattern) {
  const trimmed = trimRegexBoundarySpaces(pattern).trim();
  if (trimmed.startsWith('\\b')) {
    const afterLeading = trimmed.slice(2).trim();
    if (afterLeading && /[^\x00-\x7F]/.test(afterLeading) && segmentStartsNonWordChar(afterLeading)) {
      return true;
    }
  }
  if (trimmed.endsWith('\\b')) {
    const beforeTrailing = trimmed.slice(0, -2).trim();
    if (beforeTrailing && /[^\x00-\x7F]/.test(beforeTrailing) && segmentEndsNonWordChar(beforeTrailing)) {
      return true;
    }
  }
  return false;
}

function isPlainLiteralRegex(pattern) {
  const stripped = pattern.trim().replace(/^\\b/, '').replace(/\\b$/, '').trim();
  if (!stripped) return false;
  return !/[.*+?^${}()|[\]\\]/.test(stripped);
}

/**
 * 自动生成修复后术语表全文
 * mode: 'minimal' (仅修复阻断性错误) | 'recommended' (体验最佳推荐)
 */
export function generateFixedGlossary(rawContent, mode = 'minimal') {
  const lines = rawContent.split(/\r?\n/);
  const result = [];
  let inSection = '';

  // 在 recommended 模式下，预先分析所有词条，确定哪些行保留、哪些行剔除
  const keptLineIndices = new Set();
  const termLineIndices = new Set();

  if (mode === 'recommended') {
    let currentSec = '';
    const keyOccurrences = new Map(); // lowerKey -> Array<{ lineIndex, normVal }>

    for (let i = 0; i < lines.length; i++) {
      const lineTrim = lines[i].trim();
      if (!lineTrim || lineTrim.startsWith('//')) continue;

      const cleanH = lineTrim.toLowerCase().replace(/[:：\s]*$/, '');
      let isH = false;
      for (const k in SECTION_HEADERS) {
        if (SECTION_HEADERS[k].includes(cleanH)) {
          currentSec = k;
          isH = true;
          break;
        }
      }
      if (isH) continue;
      if (currentSec !== 'TERMS' && currentSec !== 'GENERAL_TERMS') continue;

      let wLine = lineTrim.replace(/[,，]$/, '');
      if (wLine.includes('//') && !wLine.startsWith('//')) {
        wLine = wLine.substring(0, wLine.indexOf('//')).trim();
      }
      const wholeQ = isWholeLineQuotedWithSeparator(wLine);
      if (wholeQ) {
        wLine = `${wholeQ.key}：${wholeQ.value}`;
      }
      let parsed = parseGlossaryKeyValuePair(wLine);
      if (!parsed) {
        const quotedFallback = parseTermFallbackWithInternalQuotes(wLine);
        if (quotedFallback) {
          wLine = quotedFallback.fixedLine;
          parsed = quotedFallback.parsed;
        }
        if (!parsed) {
          const matchB = wLine.match(/^([A-Za-z0-9\s.'"-]+?)\s+([\u4e00-\u9fa5\u3040-\u30ff\u0400-\u04ff].*)$/);
          if (matchB) {
            wLine = `${matchB[1].trim()}：${matchB[2].trim()}`;
            parsed = parseGlossaryKeyValuePair(wLine);
          }
        }
      }

      if (parsed) {
        const k = smartUnquote(parsed.key).toLowerCase();
        const v = smartUnquote(parsed.value.replace(/\/\/.*$/, '').replace(/[,，]$/, '')).toLowerCase();
        termLineIndices.add(i);
        if (!keyOccurrences.has(k)) {
          keyOccurrences.set(k, []);
        }
        keyOccurrences.get(k).push({ lineIndex: i, normVal: v });
      }
    }

    for (const [k, occs] of keyOccurrences.entries()) {
      if (occs.length === 1) {
        keptLineIndices.add(occs[0].lineIndex);
      } else {
        const distinctVals = new Set(occs.map(o => o.normVal));
        if (distinctVals.size === 1) {
          // 完全相同的重复：默认保留首次出现的规则
          keptLineIndices.add(occs[0].lineIndex);
        } else {
          // 相同原文不同译文的重复：默认保留最后出现的规则
          keptLineIndices.add(occs[occs.length - 1].lineIndex);
        }
      }
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();

    if (!trimmed) {
      result.push('');
      continue;
    }

    if (trimmed.startsWith('//')) {
      if (mode === 'recommended') {
        const dateMatch1 = rawLine.match(/^(\s*(?:\/\/)?\s*(?:更新时间|last_updated)\s*[:：]\s*)(\d{2})[-/.](\d{2})[-/.](\d{4})(.*)$/i);
        if (dateMatch1) {
          result.push(`${dateMatch1[1]}${dateMatch1[4]}-${dateMatch1[3]}-${dateMatch1[2]}${dateMatch1[5]}`.replace(/[,，]$/, ''));
          continue;
        }
        const dateMatch2 = rawLine.match(/^(\s*(?:\/\/)?\s*(?:更新时间|last_updated)\s*[:：]\s*)(\d{4})[/.年](\d{1,2})[/.月](\d{1,2})日?(.*)$/i);
        if (dateMatch2) {
          const y = dateMatch2[2];
          const m = dateMatch2[3].padStart(2, '0');
          const d = dateMatch2[4].padStart(2, '0');
          result.push(`${dateMatch2[1]}${y}-${m}-${d}${dateMatch2[5]}`.replace(/[,，]$/, ''));
          continue;
        }
        result.push(rawLine.replace(/[,，]$/, ''));
        continue;
      }
      result.push(rawLine);
      continue;
    }

    const cleanHeader = trimmed.toLowerCase().replace(/[:：\s]*$/, '');
    let isHeader = false;
    for (const key in SECTION_HEADERS) {
      if (SECTION_HEADERS[key].includes(cleanHeader)) {
        inSection = key;
        isHeader = true;
        result.push(trimmed.replace(/[:：\s]*$/, ''));
        break;
      }
    }
    if (isHeader) continue;

    // 在 recommended 模式下，检查是否为需要剔除的冲突/重复行
    if (mode === 'recommended' && termLineIndices.has(i) && !keptLineIndices.has(i)) {
      continue;
    }

    // 元数据区
    if (!inSection) {
      if (mode === 'recommended') {
        // 支持 DD-MM-YYYY, YYYY.MM.DD, YYYY/MM/DD 等非标格式自动转为 YYYY-MM-DD
        const dateMatch1 = rawLine.match(/^(\s*(?:更新时间|last_updated)\s*[:：]\s*)(\d{2})[-/.](\d{2})[-/.](\d{4})(.*)$/i);
        if (dateMatch1) {
          result.push(`${dateMatch1[1]}${dateMatch1[4]}-${dateMatch1[3]}-${dateMatch1[2]}${dateMatch1[5]}`.replace(/[,，]$/, ''));
          continue;
        }
        const dateMatch2 = rawLine.match(/^(\s*(?:更新时间|last_updated)\s*[:：]\s*)(\d{4})[/.年](\d{1,2})[/.月](\d{1,2})日?(.*)$/i);
        if (dateMatch2) {
          const y = dateMatch2[2];
          const m = dateMatch2[3].padStart(2, '0');
          const d = dateMatch2[4].padStart(2, '0');
          result.push(`${dateMatch2[1]}${y}-${m}-${d}${dateMatch2[5]}`.replace(/[,，]$/, ''));
          continue;
        }
        result.push(rawLine.replace(/[,，]$/, ''));
        continue;
      }
      result.push(rawLine);
      continue;
    }

    const leadingIndent = (rawLine.match(/^([ \t]*)/) || ['', ''])[1];

    if (inSection === 'FORBIDDEN_TERMS') {
      result.push(`${leadingIndent}${trimmed.replace(/[,，]$/, '')}`);
      continue;
    }

    if (inSection === 'REGEX_TERMS') {
      result.push(fixRegexLine(rawLine, mode));
      continue;
    }

    // TERMS 或 GENERAL_TERMS
    let workingLine = trimmed.replace(/[,，]$/, '');
    let inlineComment = '';
    if (workingLine.includes('//') && !workingLine.startsWith('//')) {
      const cIdx = workingLine.indexOf('//');
      inlineComment = workingLine.substring(cIdx).trim();
      workingLine = workingLine.substring(0, cIdx).trim();
    }

    // 检查整行被引号包裹
    const wholeQuoted = isWholeLineQuotedWithSeparator(workingLine);
    if (wholeQuoted) {
      workingLine = `${wholeQuoted.key}：${wholeQuoted.value}`;
    }

    let parsed = parseGlossaryKeyValuePair(workingLine);

    // 若解析失败，尝试自动修复
    if (!parsed) {
      // 1. 撇号未加双引号
      const quotedFallback = parseTermFallbackWithInternalQuotes(workingLine);
      if (quotedFallback) {
        workingLine = quotedFallback.fixedLine;
        parsed = quotedFallback.parsed;
      }

      // 2. 缺失冒号或等号（误用逗号或仅有空格）
      if (!parsed) {
        const commaBoundary = workingLine.match(/^(.+?)\s*[,，]\s*([\u4e00-\u9fa5\u3040-\u30ff\u0400-\u04ff].*)$/);
        if (commaBoundary) {
          workingLine = `${commaBoundary[1].trim()}：${commaBoundary[2].trim()}`;
          parsed = parseGlossaryKeyValuePair(workingLine);
        } else {
          const matchBoundary = workingLine.match(/^([A-Za-z0-9\s.'"-]+?)\s+([\u4e00-\u9fa5\u3040-\u30ff\u0400-\u04ff].*)$/);
          if (matchBoundary) {
            workingLine = `${matchBoundary[1].trim()}：${matchBoundary[2].trim()}`;
            parsed = parseGlossaryKeyValuePair(workingLine);
          } else {
            const spaceParts = workingLine.split(/\s{2,}|\t/);
            if (spaceParts.length >= 2) {
              workingLine = `${spaceParts[0].trim()}：${spaceParts.slice(1).join(' ').trim()}`;
              parsed = parseGlossaryKeyValuePair(workingLine);
            }
          }
        }
      }
    }

    if (!parsed) {
      result.push(rawLine);
      continue;
    }

    if (parsed && hasTopLevelResidualSeparator(parsed.value) && !/^https?:\/\//.test(parsed.value)) {
      const lastSepMatch = workingLine.match(/^(.+)\s*([:=：＝])\s*([\u4e00-\u9fa5\u3040-\u30ff].*)$/);
      if (lastSepMatch) {
        workingLine = `"${smartUnquote(lastSepMatch[1].trim())}"：${lastSepMatch[3].trim()}`;
        parsed = parseGlossaryKeyValuePair(workingLine);
      }
    }

    let key = parsed.key.trim();
    let val = parsed.value.trim();
    let sep = parsed.separator === '=' ? ' = ' : '：';

    // 修复等号两侧分段数不匹配问题（转为冒号以确保兼容）
    if (parsed.separator === '=') {
      const keyParts = smartSplit(smartUnquote(key), TERM_SEPARATOR_RE);
      const valParts = smartSplit(smartUnquote(val), TRANSLATION_SEPARATOR_RE);
      if (keyParts.length > 1 && keyParts.length !== valParts.length) {
        sep = '：';
      }
    }

    const subKeys = [key];

    for (const subK of subKeys) {
      let finalKey = subK;
      let finalSep = sep;
      let finalVal = val;

      const isQuoted = isQuotedString(finalKey);
      const unquotedKey = smartUnquote(finalKey);
      const hasQuoteOrApostrophe = /[\'‘’"“”]/.test(unquotedKey);
      const hasConnectorOrAssoc = /[:：=＝]/.test(unquotedKey);
      const isSingleWordDot = /^[A-Za-z]+\.$/.test(unquotedKey);

      // 基础修复：包含连接符/关联符或撇号/引号未加引号时必须补齐引号
      if ((hasConnectorOrAssoc || hasQuoteOrApostrophe) && !isQuoted) {
        finalKey = `"${unquotedKey}"`;
      }

      if (mode === 'recommended') {
        // 体验最佳版：智能脱引号 / 规范化引号
        // 1. 如果用户为仅包含豁免标点的词条加了外层引号，自动移除外层引号，释放等号关联语法潜能
        if (isQuoted && !hasConnectorOrAssoc && !hasQuoteOrApostrophe && !isSingleWordDot) {
          finalKey = unquotedKey;
        } else if (hasConnectorOrAssoc || hasQuoteOrApostrophe || isSingleWordDot) {
          // 2. 对于确实需要引号包裹的词条，规范化为标准的英文半角双引号 "
          finalKey = `"${unquotedKey}"`;
        }

        // 原文单个单词等号转为冒号
        if (finalSep === ' = ') {
          const kParts = smartSplit(smartUnquote(finalKey), TERM_SEPARATOR_RE);
          if (kParts.length === 1) {
            finalSep = '：';
          }
        }

        // 冒号升级为等号（仅当两边均多词且部分数对齐时）
        if (inSection === 'TERMS' && (finalSep === '：' || finalSep === ':')) {
          const kParts = smartSplit(smartUnquote(finalKey), TERM_SEPARATOR_RE);
          const vParts = smartSplit(smartUnquote(finalVal), TRANSLATION_SEPARATOR_RE);
          if (kParts.length > 1 && kParts.length === vParts.length) {
            finalSep = ' = ';
          }
        }

        // 行尾注释提取到前一行
        if (inlineComment) {
          result.push(`${leadingIndent}${inlineComment}`);
          inlineComment = '';
        }
      }

      if (inlineComment) {
        result.push(`${leadingIndent}${finalKey}${finalSep}${finalVal}          ${inlineComment}`);
      } else {
        result.push(`${leadingIndent}${finalKey}${finalSep}${finalVal}`);
      }
    }
  }

  return result.join('\n').replace(/\n{3,}/g, '\n\n');
}

/**
 * 结构化审查单个术语表文件
 */
export function lintGlossaryFile(filePath, baseBranchContent = null) {
  const fileName = path.basename(filePath);
  const content = fs.readFileSync(filePath, 'utf-8');
  const lines = content.split(/\r?\n/);

  const fileReport = {
    file: fileName,
    filePath,
    rawContent: content,
    errors: [],
    warnings: [],
    errorGroups: {},
    warningGroups: {},
    stats: {
      terms: 0,
      generalTerms: 0,
      forbiddenTerms: 0,
      regexTerms: 0
    }
  };

  function addIssue(groupMap, list, typeKey, typeTitle, fullLine) {
    if (!groupMap[typeKey]) {
      groupMap[typeKey] = { title: typeTitle, items: [] };
    }
    groupMap[typeKey].items.push(fullLine);
    list.push(fullLine);
  }

  // 1. 文件后缀检查
  if (!fileName.endsWith('.txt')) {
    addIssue(fileReport.errorGroups, fileReport.errors, 'file_ext', '文件缺少 `.txt` 后缀', fileName);
  }

  // 2. 扫描并定位各区域
  const sections = [];
  const metadataLines = [];
  let inMetadata = true;

  for (let i = 0; i < lines.length; i++) {
    const trimmedLine = lines[i].trim().toLowerCase().replace(/[:：\s]*$/, '');
    let matchedHeaderKey = null;

    for (const key in SECTION_HEADERS) {
      if (SECTION_HEADERS[key].includes(trimmedLine)) {
        matchedHeaderKey = key;
        break;
      }
    }

    if (matchedHeaderKey) {
      sections.push({ type: matchedHeaderKey, title: lines[i].trim(), start: i + 1 });
      inMetadata = false;
    } else if (inMetadata && lines[i].trim()) {
      metadataLines.push({ text: lines[i], lineNo: i + 1 });
    }
  }

  // 3. 元数据区检查
  const metadata = {};
  const metadataRegex = /^\s*(?:\/\/)?\s*(maintainer|version|last_updated|visibility|feedback|contact|维护者|版本号|更新时间|可见性|反馈方式|联系方式)\s*[:：]\s*(.*?)\s*[,，]?\s*$/i;

  for (const item of metadataLines) {
    const match = item.text.match(metadataRegex);
    if (match) {
      const rawKey = match[1].trim().toLowerCase();
      const val = match[2].trim();
      const keyMap = {
        '维护者': 'maintainer', '版本号': 'version', '更新时间': 'last_updated',
        '可见性': 'visibility', '反馈方式': 'feedback', '联系方式': 'feedback', 'contact': 'feedback'
      };
      const key = keyMap[rawKey] || rawKey;
      metadata[key] = val;
    } else if (!item.text.trim().startsWith('//')) {
      addIssue(fileReport.warningGroups, fileReport.warnings, 'metadata_format', '元数据格式不规范', item.text.trim());
    }
  }

  if (!metadata.version) {
    addIssue(fileReport.errorGroups, fileReport.errors, 'missing_version', '元数据缺失版本号', '版本号：1.0.0');
  }
  if (!metadata.maintainer) {
    addIssue(fileReport.errorGroups, fileReport.errors, 'missing_maintainer', '元数据缺失维护者', '维护者：昵称');
  }

  // 日期格式检查
  if (metadata.last_updated) {
    const dateStr = metadata.last_updated;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
      addIssue(fileReport.warningGroups, fileReport.warnings, 'date_format', '元数据中更新时间格式不符合规范。建议统一使用 ISO 8601 标准 `YYYY-MM-DD` 格式。', `更新时间：${dateStr}`);
    }
  }

  // 对比主分支已有版本号
  if (metadata.version && baseBranchContent) {
    const baseMatch = baseBranchContent.match(/^\s*(?:版本号|version)\s*[:：]\s*([^\s,，]+)/im);
    if (baseMatch && baseMatch[1]) {
      const baseVersion = baseMatch[1].trim();
      const cmp = compareVersions(metadata.version, baseVersion);
      if (cmp <= 0) {
        addIssue(fileReport.errorGroups, fileReport.errors, 'version_not_bumped', '版本号未递增', `当前版本号 (v${metadata.version}) 必须大于主分支已有版本号 (v${baseVersion})`);
      }
    }
  }

  // 4. 有效分区检查
  if (sections.length === 0) {
    addIssue(fileReport.errorGroups, fileReport.errors, 'missing_section', '文件缺少有效分区标题', '请至少包含「词条」、「通用词条」、「禁翻词条」或「正则表达式」中的一个。');
    return fileReport;
  }

  // 5. 逐行解析审查各分区词条
  const termEntriesByKey = new Map();

  for (let s = 0; s < sections.length; s++) {
    const section = sections[s];
    const end = (s + 1 < sections.length) ? sections[s + 1].start - 1 : lines.length;
    const sectionLines = lines.slice(section.start, end);

    for (let j = 0; j < sectionLines.length; j++) {
      const rawLine = sectionLines[j];
      const lineNo = section.start + j + 1;
      const line = rawLine.trim();
      if (!line || line.startsWith('//')) continue;

      // 检查行尾注释 //
      if (line.includes('//') && !line.startsWith('//')) {
        addIssue(fileReport.warningGroups, fileReport.warnings, 'inline_comment', '规则内包含行尾注释。建议将说明/注释单独另起一行。', rawLine.trim());
      }

      // 检查行尾多余逗号
      if (/[,，]$/.test(line)) {
        addIssue(fileReport.warningGroups, fileReport.warnings, 'trailing_comma', '规则末尾包含多余逗号。建议去除。', rawLine.trim());
      }

      const cleanLine = line.replace(/[,，]$/, '');

      if (section.type === 'FORBIDDEN_TERMS') {
        fileReport.stats.forbiddenTerms++;
        continue;
      }

      if (section.type === 'REGEX_TERMS') {
        fileReport.stats.regexTerms++;
        const regexParsed = parseRegexRuleLine(cleanLine);
        if (!regexParsed || !regexParsed.pattern) {
          addIssue(fileReport.errorGroups, fileReport.errors, 'regex_missing_sep', '正则表达式缺少冒号连接符', rawLine.trim());
          continue;
        }
        if (regexParsed.separator === '=') {
          addIssue(fileReport.errorGroups, fileReport.errors, 'regex_equals_sep', '正则表达式区误用了关联符 `=`，请改用冒号 `:`', rawLine.trim());
        }
        const issues = analyzeRegexRule(regexParsed.pattern, regexParsed.replacement);
        for (const issue of issues) {
          if (issue.level === 'error') {
            addIssue(fileReport.errorGroups, fileReport.errors, issue.key, issue.title, rawLine.trim());
          } else {
            addIssue(fileReport.warningGroups, fileReport.warnings, issue.key, issue.title, rawLine.trim());
          }
        }
        continue;
      }

      // TERMS 或 GENERAL_TERMS
      if (section.type === 'TERMS') fileReport.stats.terms++;
      if (section.type === 'GENERAL_TERMS') fileReport.stats.generalTerms++;

      const wholeQuoted = isWholeLineQuotedWithSeparator(cleanLine);
      if (wholeQuoted) {
        addIssue(fileReport.errorGroups, fileReport.errors, 'whole_line_quoted', '引号包裹了整条规则', rawLine.trim());
      }

      const parsed = wholeQuoted ? { key: wholeQuoted.key, value: wholeQuoted.value, separator: ':' } : parseGlossaryKeyValuePair(cleanLine);
      if (!parsed) {
        if (cleanLine.includes("'") || cleanLine.includes('‘') || cleanLine.includes('"') || cleanLine.includes('“')) {
          addIssue(fileReport.errorGroups, fileReport.errors, 'unquoted_apostrophe', '规则原文包含撇号或引号但未用引号包裹', rawLine.trim());
        } else {
          addIssue(fileReport.errorGroups, fileReport.errors, 'missing_separator', '翻译词条区规则缺失连接符 `:` 或关联符 `=`', rawLine.trim());
        }
        continue;
      }

      const key = parsed.key.trim();
      const val = parsed.value.trim().replace(/[,，]$/, '');

      // 检查原文是否包含连接符/关联符或撇号/引号（必须加引号，支持各类成对引号）
      const unquotedKey = smartUnquote(key);
      const isQuoted = isQuotedString(key);
      const hasQuoteOrApostrophe = /[\'‘’"“”]/.test(unquotedKey);
      const hasConnectorOrAssoc = /[:：=＝]/.test(unquotedKey);
      const isSingleWordDot = /^[A-Za-z]+\.$/.test(unquotedKey);

      if (!isQuoted) {
        if (hasQuoteOrApostrophe) {
          addIssue(fileReport.errorGroups, fileReport.errors, 'unquoted_apostrophe', '规则原文包含撇号或引号但未用引号包裹', rawLine.trim());
        } else if (hasConnectorOrAssoc || (hasTopLevelResidualSeparator(val) && !/^https?:\/\//.test(val))) {
          addIssue(fileReport.errorGroups, fileReport.errors, 'unquoted_dangerous_punc', '规则原文包含连接符 `:` 或关联符 `=` 但未用引号包裹', rawLine.trim());
        } else if (isSingleWordDot) {
          addIssue(fileReport.warningGroups, fileReport.warnings, 'trailing_abbrev_dot', '单个单词末尾包含缩写点 `.`，建议包裹引号以确保严格词边界匹配。', rawLine.trim());
        }
      }

      // 检查等号关联语法（=）：放进“格式与体验建议”
      if (parsed.separator === '=') {
        const keyParts = smartSplit(unquotedKey, TERM_SEPARATOR_RE);
        const valParts = smartSplit(smartUnquote(val), TRANSLATION_SEPARATOR_RE);
        if (keyParts.length === 1) {
          addIssue(fileReport.warningGroups, fileReport.warnings, 'single_word_equals', '单个单词无需使用 `=` 关联语法。建议改为冒号 `:`。', rawLine.trim());
        } else if (keyParts.length > 1 && keyParts.length !== valParts.length) {
          addIssue(fileReport.warningGroups, fileReport.warnings, 'unequal_equal_parts', '`=` 语法规则原文部分数与译文部分数不一致。建议检查。', rawLine.trim());
        } else if (isQuoted && !hasConnectorOrAssoc && !hasQuoteOrApostrophe && !isSingleWordDot) {
          addIssue(fileReport.warningGroups, fileReport.warnings, 'unnecessary_equals_quotes', '`=` 关联语法规则包裹了外层引号，会导致词条无法拆分匹配。建议去除外层引号。', rawLine.trim());
        }
      } else {
        // 复合专有名词使用冒号但分段数对齐，建议升级为等号以支持拆分匹配
        if (section.type === 'TERMS') {
          const cleanVal = val.replace(/\/\/.*$/, '').trim();
          const parts = smartSplit(unquotedKey, TERM_SEPARATOR_RE);
          const valParts = smartSplit(smartUnquote(cleanVal), TRANSLATION_SEPARATOR_RE);
          if (parts.length > 1 && parts.length === valParts.length) {
            addIssue(fileReport.warningGroups, fileReport.warnings, 'person_colon', '复合专有名词使用了 `:` 语法。建议改用 `=` 语法以支持拆分自动匹配。', rawLine.trim());
          }
        }
      }

      // 记录词条，用于后续冲突与完全重复分析
      const lowerKey = smartUnquote(key).toLowerCase();
      const cleanVal = smartUnquote(val.replace(/\/\/.*$/, '').replace(/[,，]$/, '')).trim();
      if (!termEntriesByKey.has(lowerKey)) {
        termEntriesByKey.set(lowerKey, []);
      }
      termEntriesByKey.get(lowerKey).push({
        lineNo,
        rawLine: rawLine.trim(),
        key: smartUnquote(key),
        cleanVal,
        sep: parsed.separator
      });
    }
  }

  // 审查同一原文不同译文与完全重复规则
  for (const [lowerKey, entries] of termEntriesByKey.entries()) {
    if (entries.length <= 1) continue;

    const distinctVals = new Set(entries.map(e => e.cleanVal.toLowerCase()));

    if (distinctVals.size > 1) {
      // 1. 同一原文词条存在不同译文
      const groupLines = entries.map(e => {
        return e.rawLine.replace(/\/\/.*$/, '').replace(/[,，]$/, '').trim();
      });
      const uniqueGroupLines = [...new Set(groupLines)];
      addIssue(
        fileReport.warningGroups,
        fileReport.warnings,
        'conflicting_translation',
        '同一原文词条存在不同译文。建议确认并统一。',
        uniqueGroupLines.join('\n')
      );
    }

    // 2. 存在完全相同的冗余规则
    const seenRuleStrings = new Set();
    for (const e of entries) {
      const normRule = `${e.key.toLowerCase()}::${e.sep}::${e.cleanVal.toLowerCase()}`;
      if (seenRuleStrings.has(normRule)) {
        addIssue(
          fileReport.warningGroups,
          fileReport.warnings,
          'duplicate_term',
          '存在完全相同的冗余规则。建议移除。',
          e.rawLine
        );
      } else {
        seenRuleStrings.add(normRule);
      }
    }
  }

  return fileReport;
}

/**
 * 生成 Markdown 审查报告
 */
export function formatMarkdownReport(reports, autoFixedList = [], isHeadBranchMain = true) {
  const isSingle = reports.length === 1;
  const singleBaseName = isSingle ? path.basename(reports[0].file, '.txt') : '';

  let md = isSingle ? `## ${singleBaseName} - 自动审查报告\n\n` : `## 在线术语表 - 自动审查报告\n\n`;

  if (autoFixedList.length > 0) {
    md += `> [!NOTE]\n`;
    md += `> **自动修复记录**：\n>\n`;
    for (const item of autoFixedList) {
      md += `> - 检测到文件 \`${item.oldName}\` 缺少 \`.txt\` 后缀，已自动补充并重命名为 \`${item.newName}\`。\n`;
    }
    md += `\n`;
  }

  // 目录生成
  md += `### 目录\n\n`;
  if (isSingle) {
    const report = reports[0];
    md += `- 规则统计\n`;
    if (report.errors.length > 0) {
      md += `- 阻断性错误\n`;
    }
    if (report.warnings.length > 0) {
      md += `- 格式与体验建议\n`;
    }
    if (report.rawContent && (report.errors.length > 0 || report.warnings.length > 0)) {
      md += `- 优化版本参考\n`;
      if (report.errors.length > 0 && report.warnings.length > 0) {
        md += `  - 1\\. 基础修复版\n`;
        md += `  - 2\\. 体验最佳版\n`;
      } else {
        md += `  - 体验最佳版\n`;
      }
    }
    if (!isHeadBranchMain) {
      md += `- 分支更新建议\n`;
    }
  } else {
    for (const report of reports) {
      md += `- 文件：\`${report.file}\`\n`;
      md += `  - 规则统计\n`;
      if (report.errors.length > 0) {
        md += `  - 阻断性错误\n`;
      }
      if (report.warnings.length > 0) {
        md += `  - 格式与体验建议\n`;
      }
      if (report.rawContent && (report.errors.length > 0 || report.warnings.length > 0)) {
        md += `  - 优化版本参考\n`;
        if (report.errors.length > 0 && report.warnings.length > 0) {
          md += `    - 1\\. 基础修复版\n`;
          md += `    - 2\\. 体验最佳版\n`;
        } else {
          md += `    - 体验最佳版\n`;
        }
      }
    }
    if (!isHeadBranchMain) {
      md += `- 分支更新建议\n`;
    }
  }
  md += `\n`;

  let totalErrors = 0;
  let totalWarnings = 0;

  const ORDERED_WARNING_KEYS = [
    'metadata_format',
    'date_format',
    'single_word_equals',
    'unequal_equal_parts',
    'unnecessary_equals_quotes',
    'person_colon',
    'trailing_abbrev_dot',
    'trailing_comma',
    'regex_boundary_space',
    'regex_non_ascii_boundary',
    'regex_empty_branch',
    'regex_strict_u_compat',
    'regex_unnecessary_literal',
    'inline_comment',
    'conflicting_translation',
    'duplicate_term'
  ];

  const WARNING_FIX_DESCRIPTIONS = {
    metadata_format: '规范元数据属性书写格式；',
    date_format: '标准化更新时间为 ISO 8601 (`YYYY-MM-DD`) 格式；',
    single_word_equals: '将单个单词的 `=` 语法规则规范化为 `:`；',
    unequal_equal_parts: '将分段数不对等的 `=` 语法规则修改为 `:`；',
    unnecessary_equals_quotes: '移除 `=` 语法规则的多余外层引号，释放自动拆分匹配；',
    person_colon: '将符合复合专有名词结构的规则升级为 `=` 语法，支持拆分自动匹配；',
    trailing_abbrev_dot: '为单个单词末尾缩写点包裹引号以确保严格词边界匹配；',
    trailing_comma: '清除规则末尾残留的逗号；',
    regex_boundary_space: '清理正则表达式 `\\b` 边界内侧的多余空格，防止语境漏匹配；',
    inline_comment: '将行尾 `//` 注释自动提取为独立行注释，避免注释混入正文替换；',
    conflicting_translation: '解决同一原文的译文冲突（默认保留最后出现的规则）；',
    duplicate_term: '移除完全相同的冗余规则（默认保留首次出现的规则）；'
  };

  const ORDERED_ERROR_KEYS = [
    'file_ext',
    'missing_section',
    'missing_version',
    'missing_maintainer',
    'version_not_bumped',
    'whole_line_quoted',
    'unquoted_apostrophe',
    'unquoted_dangerous_punc',
    'missing_separator',
    'regex_equals_sep',
    'regex_missing_sep',
    'regex_fullwidth_syntax',
    'regex_unsupported_flag',
    'regex_capture_mismatch',
    'regex_syntax',
    'regex_empty_match',
    'regex_redos'
  ];

  for (const report of reports) {
    totalErrors += report.errors.length;
    totalWarnings += report.warnings.length;

    const fileSlug = report.file.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]/g, '');

    if (!isSingle) {
      md += `### 文件：\`${report.file}\`\n\n`;
      md += `#### 规则统计\n\n`;
    } else {
      md += `### 规则统计\n\n`;
    }
    md += `词条区：${report.stats.terms} 条，通用词条区：${report.stats.generalTerms} 条，禁翻词条区：${report.stats.forbiddenTerms} 条，正则表达式：${report.stats.regexTerms} 条。\n\n`;

    // 阻断性错误
    if (report.errors.length > 0) {
      md += isSingle ? `### 阻断性错误\n\n` : `#### 阻断性错误\n\n`;
      let errIdx = 1;
      const sortedErrorKeys = Object.keys(report.errorGroups).sort((a, b) => {
        const ia = ORDERED_ERROR_KEYS.indexOf(a);
        const ib = ORDERED_ERROR_KEYS.indexOf(b);
        return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
      });

      for (const key of sortedErrorKeys) {
        const group = report.errorGroups[key];
        const countStr = `（共 ${group.items.length} 处）`;
        let titleStr = group.title;
        if (!titleStr.includes('（共')) {
          titleStr = `${titleStr}${countStr}`;
        }
        if (!titleStr.endsWith('：') && !titleStr.endsWith(':')) {
          titleStr += '：';
        }

        const prefix = sortedErrorKeys.length > 1 ? `${errIdx}. ` : '';
        md += `${prefix}${titleStr}\n\n`;
        md += '```text\n';
        md += group.items.join('\n') + '\n';
        md += '```\n\n';
        errIdx++;
      }
    }

    // 格式与体验建议
    if (report.warnings.length > 0) {
      md += isSingle ? `### 格式与体验建议\n\n` : `#### 格式与体验建议\n\n`;
      let warnIdx = 1;
      const sortedWarningKeys = Object.keys(report.warningGroups).sort((a, b) => {
        const ia = ORDERED_WARNING_KEYS.indexOf(a);
        const ib = ORDERED_WARNING_KEYS.indexOf(b);
        return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
      });

      for (const key of sortedWarningKeys) {
        const group = report.warningGroups[key];
        let titleStr = group.title;
        const countStr = key === 'duplicate_term' ? `（共 ${group.items.length} 条）` : `（共 ${group.items.length} 处）`;
        
        if (!titleStr.includes('（共')) {
          if (titleStr.includes('。')) {
            const dotIdx = titleStr.indexOf('。');
            titleStr = `${titleStr.substring(0, dotIdx)}${countStr}。${titleStr.substring(dotIdx + 1)}`;
          } else {
            titleStr = `${titleStr}${countStr}`;
          }
        }
        if (!titleStr.endsWith('：') && !titleStr.endsWith(':') && !titleStr.endsWith('。')) {
          titleStr += '：';
        }

        const prefix = sortedWarningKeys.length > 1 ? `${warnIdx}. ` : '';
        md += `${prefix}${titleStr}\n\n`;
        md += '```text\n';
        if (key === 'conflicting_translation') {
          md += group.items.join('\n\n') + '\n';
        } else {
          md += group.items.join('\n') + '\n';
        }
        md += '```\n\n';
        warnIdx++;
      }
    }

    if (report.errors.length === 0 && report.warnings.length === 0) {
      md += `> [!TIP]\n`;
      md += `> 该术语表编写极其规范，未发现任何格式语法问题，符合 AOT 客户端解析标准！\n\n`;
    }

    // 优化版本参考
    if (report.rawContent && (report.errors.length > 0 || report.warnings.length > 0)) {
      const fixedMinimal = generateFixedGlossary(report.rawContent, 'minimal');
      const fixedRecommended = generateFixedGlossary(report.rawContent, 'recommended');

      md += `---\n\n`;
      md += isSingle ? `### 优化版本参考\n\n` : `#### 优化版本参考\n\n`;

      const hasErrors = report.errors.length > 0;
      const hasWarnings = report.warnings.length > 0;

      if (hasErrors && hasWarnings) {
        // 双版本：1. 基础修复版  2. 体验最佳版
        md += isSingle ? `#### 1. 基础修复版\n\n` : `##### 1. 基础修复版\n\n`;
        md += `> [!TIP]\n`;
        md += `> 该版本仅修复阻断性错误：补齐缺失的连接符或关联符、为危险标点补齐引号、修正正则区误用的 \`=\` 与全角分组符号等，保留维护者原有的书写习惯、注释与格式。\n\n`;
        md += '```text\n';
        md += fixedMinimal.trim() + '\n';
        md += '```\n\n';

        md += isSingle ? `#### 2. 体验最佳版\n\n` : `##### 2. 体验最佳版\n\n`;
        md += `> [!TIP]\n`;

        const activeFixes = [];
        for (const wKey of ORDERED_WARNING_KEYS) {
          if (report.warningGroups[wKey] && WARNING_FIX_DESCRIPTIONS[wKey]) {
            activeFixes.push(WARNING_FIX_DESCRIPTIONS[wKey]);
          }
        }

        if (activeFixes.length > 0) {
          md += `> 该版本在版本 1 的基础上，进一步完成了：\n`;
          activeFixes.forEach((fixText, idx) => {
            let text = fixText;
            if (idx === activeFixes.length - 1 && text.endsWith('；')) {
              text = text.slice(0, -1) + '。';
            }
            const pfx = activeFixes.length > 1 ? `${idx + 1}. ` : '';
            md += `> ${pfx}${text}\n`;
          });
          md += `\n`;
        } else {
          md += `> 该版本在版本 1 的基础上，进一步规范了词条排版与格式排布。\n\n`;
        }
        md += '```text\n';
        md += fixedRecommended.trim() + '\n';
        md += '```\n\n';
      } else {
        // 单版本：直接呈现为“体验最佳版”（无需编号）
        md += isSingle ? `#### 体验最佳版\n\n` : `##### 体验最佳版\n\n`;
        md += `> [!TIP]\n`;
        if (hasErrors) {
          md += `> 该版本修复了阻断性错误，规范了术语表语法与排版。\n\n`;
        } else {
          const activeFixes = [];
          for (const wKey of ORDERED_WARNING_KEYS) {
            if (report.warningGroups[wKey] && WARNING_FIX_DESCRIPTIONS[wKey]) {
              activeFixes.push(WARNING_FIX_DESCRIPTIONS[wKey]);
            }
          }
          if (activeFixes.length > 0) {
            md += `> 该版本完成了以下优化：\n`;
            activeFixes.forEach((fixText, idx) => {
              let text = fixText;
              if (idx === activeFixes.length - 1 && text.endsWith('；')) {
                text = text.slice(0, -1) + '。';
              }
              const pfx = activeFixes.length > 1 ? `${idx + 1}. ` : '';
              md += `> ${pfx}${text}\n`;
            });
            md += `\n`;
          } else {
            md += `> 该版本进一步规范了词条排版与格式排布。\n\n`;
          }
        }
        md += '```text\n';
        md += fixedRecommended.trim() + '\n';
        md += '```\n\n';
      }
    }
  }

  if (!isHeadBranchMain) {
    md += `---\n\n`;
    md += `### 分支更新建议\n\n`;
    md += `> [!TIP]\n`;
    md += `> 检测到当前分支非 \`main\` 主分支。建议后续在网页端直接选择 **Commit directly to the \`main\` branch** 进行保存与更新。这样订阅了你 \`main\` 分支链接的读者无需重新导入，就能永久自动接收更新。\n\n`;
  }

  // 避免超过 GitHub 评论 65536 字符限制
  if (md.length > 60000) {
    md = md.substring(0, 59500) + '\n\n> [!WARNING]\n> 报告内容过长，部分内容已截断。\n\n<!-- aria-glossary-review -->\n';
  } else {
    md += `\n<!-- aria-glossary-review -->\n`;
  }

  return { markdown: md, totalErrors, totalWarnings };
}

// CLI 执行入口
const isMainModule = Boolean(
  process.argv[1] && (
    path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) ||
    (fs.existsSync(process.argv[1]) && fs.existsSync(fileURLToPath(import.meta.url)) && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)))
  )
);
if (isMainModule) {
  const args = process.argv.slice(2);
  let shouldFix = false;
  let headBranch = 'main';
  let baseDir = '';
  const explicitFiles = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--fix') {
      shouldFix = true;
    } else if (a === '--head-branch' && args[i + 1]) {
      headBranch = args[++i];
    } else if (a === '--base-dir' && args[i + 1]) {
      baseDir = path.resolve(args[++i]);
    } else if (!a.startsWith('--') && (a.endsWith('.txt') || fs.existsSync(a))) {
      explicitFiles.push(a);
    }
  }

  const glossariesDir = path.resolve('glossaries');
  let autoFixed = [];
  if (shouldFix) {
    autoFixed = autoFixMissingTxtExtensions(glossariesDir);
  } else if (fs.existsSync('.auto_fixed_files.json')) {
    try {
      const list = JSON.parse(fs.readFileSync('.auto_fixed_files.json', 'utf-8'));
      autoFixed = list.map(f => ({ oldName: path.basename(f), newName: `${path.basename(f)}.txt` }));
    } catch (e) {}
  }

  let filesToLint = [];
  if (explicitFiles.length > 0) {
    filesToLint = explicitFiles;
  } else if (fs.existsSync(glossariesDir)) {
    filesToLint = fs.readdirSync(glossariesDir)
      .filter(f => !f.startsWith('.') && !f.endsWith('.json'))
      .map(f => path.join(glossariesDir, f));
  }

  const reports = [];
  for (const f of filesToLint) {
    const full = path.isAbsolute(f) ? f : path.resolve(f);
    if (fs.existsSync(full) && fs.statSync(full).isFile()) {
      let baseBranchContent = null;
      if (baseDir && fs.existsSync(baseDir)) {
        const rel = path.relative(process.cwd(), full);
        const candidates = [path.join(baseDir, rel)];
        if (rel.endsWith('.txt')) candidates.push(path.join(baseDir, rel.slice(0, -4)));
        const basePath = candidates.find(p => fs.existsSync(p) && fs.statSync(p).isFile());
        if (basePath) {
          baseBranchContent = fs.readFileSync(basePath, 'utf-8');
        }
      }
      reports.push(lintGlossaryFile(full, baseBranchContent));
    }
  }

  const { markdown, totalErrors } = formatMarkdownReport(reports, autoFixed, headBranch === 'main');
  console.log(markdown);

  if (totalErrors > 0) {
    process.exit(1);
  }
  process.exit(0);
}
