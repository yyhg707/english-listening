(function (root) {
  'use strict';

  var CJK_RUN = /[\u2E80-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF\u3000-\u303F]+/;

  // Words that end with a period but usually do not end a sentence.
  var ABBR = new Set([
    'mr', 'mrs', 'ms', 'dr', 'prof', 'sr', 'jr', 'st', 'mt', 'vs', 'etc', 'cf', 'al',
    'fig', 'figs', 'vol', 'vols', 'ch', 'sec', 'inc', 'ltd', 'co', 'corp', 'dept',
    'univ', 'gov', 'approx', 'gen', 'col', 'capt', 'lt', 'sgt', 'rev', 'hon',
    'jan', 'feb', 'apr', 'jun', 'jul', 'aug', 'sep', 'sept', 'oct', 'nov', 'dec'
  ]);
  // Only treated as abbreviations when a number follows ("No. 5", "p. 12").
  var ABBR_BEFORE_NUMBER = new Set(['no', 'nos', 'p', 'pp']);

  var MAX_LEN = 350;
  var CHUNK_LEN = 250;

  function normalize(raw) {
    return String(raw || '')
      .replace(/\r\n?/g, '\n')
      .replace(/[\u00AD\u200B-\u200D\uFEFF]/g, '')
      .replace(/\u00A0/g, ' ')
      .replace(/\t/g, ' ')
      .replace(/(https?:\/\/|www\.)\S+/gi, '\n')
      .replace(/([A-Za-z])-\n[ ]*([a-z])/g, '$1$2');
  }

  function isBoundary(text, punctStart, punct, nextChar) {
    if (!nextChar) return true;
    if (/[a-z]/.test(nextChar)) return false;
    if (punct.charAt(0) !== '.' || punct.length > 1) return true;

    var before = text.slice(0, punctStart).match(/(\S+)$/);
    if (!before) return true;
    var token = before[1].replace(/^["'“‘(\[]+/, '');
    var lower = token.toLowerCase();

    if (ABBR.has(lower)) return false;
    if (ABBR_BEFORE_NUMBER.has(lower) && /[0-9]/.test(nextChar)) return false;
    if (/^[A-Z]$/.test(token)) return false;
    if (/^([A-Za-z]\.)+[A-Za-z]$/.test(token)) return false;
    return true;
  }

  function splitSentences(text) {
    var out = [];
    var re = /([.!?…]+)(["'”’)\]]*)(\s+|$)/g;
    var start = 0;
    var m;
    while ((m = re.exec(text)) !== null) {
      if (m[0].length === 0) { re.lastIndex++; continue; }
      var end = m.index + m[1].length + m[2].length;
      var nextChar = text.charAt(m.index + m[0].length);
      if (isBoundary(text, m.index, m[1], nextChar)) {
        out.push(text.slice(start, end));
        start = m.index + m[0].length;
      }
    }
    if (start < text.length) out.push(text.slice(start));
    return out;
  }

  function chunkLong(s) {
    if (s.length <= MAX_LEN) return [s];
    var parts = s.split(/(?<=[,;:])\s+/);
    var out = [];
    var cur = '';
    parts.forEach(function (p) {
      if (cur && (cur.length + 1 + p.length) > CHUNK_LEN) {
        out.push(cur);
        cur = p;
      } else {
        cur = cur ? cur + ' ' + p : p;
      }
    });
    if (cur) out.push(cur);
    return out;
  }

  function clean(s) {
    return s
      .replace(/\s+/g, ' ')
      .replace(/^[\s•·▪●◦■□►*\-–—,;:)\]]+/, '')
      .replace(/[\s,;:(\[\-–—]+$/, '')
      .trim();
  }

  function isEnglish(s) {
    var words = s.match(/[A-Za-z]+(?:['’][A-Za-z]+)*/g) || [];
    if (words.length < 2) return false;
    var letters = (s.match(/[A-Za-z]/g) || []).length;
    var visible = s.replace(/\s/g, '').length;
    if (letters / visible < 0.5) return false;
    return true;
  }

  var SMALL_WORDS = new Set(['a', 'an', 'the', 'of', 'and', 'or', 'in', 'on', 'at', 'to', 'for', 'with', 'by']);
  var LIST_START = /^([•·▪●◦■□►*\-–—]|\d{1,2}[.)])\s+/;

  function endsLikeHeading(line) {
    if (/[.!?…,;:"”’)\]]$/.test(line)) return false;
    var parts = line.split(/\s+/);
    if (parts.length <= 3) return true;
    return parts.length <= 8 && parts.every(function (w) {
      return /^[^a-z]/.test(w) || SMALL_WORDS.has(w);
    });
  }

  // Joins hard-wrapped lines back together, but keeps headings,
  // list items and similar short lines as separate blocks.
  function blocks(para) {
    var out = [];
    var cur = [];
    para.split('\n').forEach(function (line) {
      line = line.trim();
      if (!line) return;
      var prev = cur[cur.length - 1];
      if (prev && (LIST_START.test(line) || (endsLikeHeading(prev) && /^["“A-Z]/.test(line)))) {
        out.push(cur.join(' '));
        cur = [];
      }
      cur.push(line);
    });
    if (cur.length) out.push(cur.join(' '));
    return out;
  }

  function extractSentences(raw) {
    var result = [];
    var blockList = [];
    normalize(raw).split(/\n[ ]*\n+/).forEach(function (para) {
      blockList.push.apply(blockList, blocks(para));
    });
    blockList.forEach(function (block) {
      block.split(CJK_RUN).forEach(function (run) {
        splitSentences(run.replace(/\s+/g, ' ').trim()).forEach(function (s) {
          chunkLong(clean(s)).forEach(function (c) {
            c = clean(c);
            if (isEnglish(c)) result.push(c);
          });
        });
      });
    });
    return result;
  }

  function hintText(sentence) {
    return sentence.replace(/[A-Za-z0-9]+/g, function (w) {
      return w.charAt(0) + '_'.repeat(w.length - 1);
    });
  }

  function words(s) {
    return String(s)
      .toLowerCase()
      .replace(/[’‘]/g, "'")
      .match(/[a-z0-9]+(?:'[a-z0-9]+)*/g) || [];
  }

  // Word-level comparison of what the user typed against the sentence.
  // Returns display units of the original sentence, each with a status
  // ("ok" | "missed" | "partial" | "plain") and the user's extra words
  // that appear before it.
  function compare(reference, typed) {
    var units = reference.split(/\s+/).filter(Boolean).map(function (text) {
      return { text: text, words: words(text.replace(/[-–—_/]/g, ' ')), extras: [] };
    });
    var ref = [];
    units.forEach(function (u, ui) {
      u.words.forEach(function () { ref.push(ui); });
    });
    var refWords = [];
    units.forEach(function (u) { refWords.push.apply(refWords, u.words); });
    var userRaw = String(typed).replace(/[-–—_/]/g, ' ').split(/\s+/).filter(function (w) {
      return words(w).length > 0;
    });
    var userWords = [];
    var userSource = [];
    userRaw.forEach(function (w, wi) {
      words(w).forEach(function (n) { userWords.push(n); userSource.push(wi); });
    });

    var n = refWords.length, m = userWords.length;
    var dp = [];
    for (var i = 0; i <= n; i++) {
      dp.push(new Array(m + 1).fill(0));
    }
    for (i = n - 1; i >= 0; i--) {
      for (var j = m - 1; j >= 0; j--) {
        dp[i][j] = refWords[i] === userWords[j]
          ? dp[i + 1][j + 1] + 1
          : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }

    var matched = new Array(n).fill(false);
    var trailing = [];
    var lastExtraSource = -1;
    i = 0; j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && refWords[i] === userWords[j]) {
        matched[i] = true; i++; j++;
      } else if (j < m && (i === n || dp[i][j + 1] >= dp[i + 1][j])) {
        if (userSource[j] !== lastExtraSource) {
          (i < n ? units[ref[i]].extras : trailing).push(userRaw[userSource[j]]);
          lastExtraSource = userSource[j];
        }
        j++;
      } else {
        i++;
      }
    }

    var k = 0;
    units.forEach(function (u) {
      if (u.words.length === 0) { u.status = 'plain'; return; }
      var hit = 0;
      u.words.forEach(function () { if (matched[k++]) hit++; });
      u.status = hit === u.words.length ? 'ok' : (hit === 0 ? 'missed' : 'partial');
    });

    var correct = matched.filter(Boolean).length;
    return {
      units: units,
      trailing: trailing,
      correct: correct,
      total: n,
      accuracy: n ? Math.round(correct / n * 100) : 0
    };
  }

  function hash(str) {
    var h = 0x811c9dc5;
    for (var i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16);
  }

  var api = {
    extractSentences: extractSentences,
    hintText: hintText,
    compare: compare,
    hash: hash
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ELText = api;
})(this);
