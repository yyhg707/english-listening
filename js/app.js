(function () {
  'use strict';

  var T = window.ELText;
  var synth = window.speechSynthesis;
  var $ = function (id) { return document.getElementById(id); };

  var COLOR_NAME = { green: '绿色', orange: '橙色', red: '红色' };
  var COLOR_SHORT = { green: '绿', orange: '橙', red: '红' };
  var MARK_LABEL = { missed: '没听出', unknown: '不认识', weak: '弱读', linking: '连读' };
  var BOOK_TABS = [
    { id: 'all', label: '全部' },
    { id: 'red', label: '红色' },
    { id: 'orange', label: '橙色' },
    { id: 'green', label: '绿色' }
  ];

  // ---------- storage ----------

  var store = {
    get: function (key, fallback) {
      try {
        var v = localStorage.getItem(key);
        return v === null ? fallback : JSON.parse(v);
      } catch (e) {
        return fallback;
      }
    },
    set: function (key, value) {
      try {
        localStorage.setItem(key, JSON.stringify(value));
        return true;
      } catch (e) {
        toast('浏览器存储空间已满，进度可能没保存上。可以在文档列表里删掉一些旧文档。');
        return false;
      }
    },
    remove: function (key) {
      try { localStorage.removeItem(key); } catch (e) { /* ignore */ }
    }
  };

  var settings = Object.assign(
    { rate: 1, voiceURI: '', dictation: false, lastDocId: '' },
    store.get('el.settings', {})
  );
  function saveSettings() { store.set('el.settings', settings); }

  function docKey(id) { return 'el.doc.' + id; }

  function docIndex() { return store.get('el.docs', []); }

  function colorCounts(d) {
    var counts = { red: 0, orange: 0, green: 0 };
    Object.keys(d.records || {}).forEach(function (i) {
      var a = d.records[i].attempts;
      if (a && a.length) counts[a[a.length - 1].color]++;
    });
    return counts;
  }

  function upsertIndex(d) {
    var list = docIndex().filter(function (x) { return x.id !== d.id; });
    list.push({
      id: d.id,
      name: d.name,
      count: d.sentences.length,
      index: d.index,
      colors: colorCounts(d),
      updatedAt: d.updatedAt
    });
    list.sort(function (a, b) { return b.updatedAt - a.updatedAt; });
    store.set('el.docs', list);
  }

  function saveDoc() {
    if (!doc) return;
    doc.updatedAt = Date.now();
    store.set(docKey(doc.id), doc);
    upsertIndex(doc);
  }

  function deleteDoc(id) {
    store.remove(docKey(id));
    store.set('el.docs', docIndex().filter(function (d) { return d.id !== id; }));
    if (settings.lastDocId === id) {
      settings.lastDocId = '';
      saveSettings();
    }
  }

  function normalizeDoc(d) {
    d.records = d.records || {};
    delete d.starred;
    delete d.starOnly;
    if (!(d.index >= 0 && d.index < d.sentences.length)) d.index = 0;
    if (d.book) {
      d.book.queue = (d.book.queue || []).filter(function (i) { return i >= 0 && i < d.sentences.length; });
      if (!d.book.queue.length) d.book = null;
      else d.book.pos = Math.min(Math.max(d.book.pos || 0, 0), d.book.queue.length - 1);
    }
    return d;
  }

  // ---------- helpers ----------

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  var toastTimer = null;
  function toast(msg) {
    var el = $('toast');
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.hidden = true; }, 2600);
  }

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = src;
      s.onload = resolve;
      s.onerror = function () { reject(new Error('加载 ' + src + ' 失败')); };
      document.head.appendChild(s);
    });
  }

  function pad(n) { return n < 10 ? '0' + n : '' + n; }

  function formatTime(ts) {
    var d = new Date(ts);
    return (d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  // ---------- reading files ----------

  function decodeText(buf) {
    var bytes = new Uint8Array(buf);
    if (bytes[0] === 0xFF && bytes[1] === 0xFE) return new TextDecoder('utf-16le').decode(buf);
    if (bytes[0] === 0xFE && bytes[1] === 0xFF) return new TextDecoder('utf-16be').decode(buf);
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(buf);
    } catch (e) {
      return new TextDecoder('gb18030').decode(buf);
    }
  }

  function readDocx(buf) {
    var ready = window.mammoth ? Promise.resolve() : loadScript('vendor/mammoth.browser.min.js');
    return ready.then(function () {
      return window.mammoth.extractRawText({ arrayBuffer: buf });
    }).then(function (r) { return r.value; });
  }

  var PAGE_NUMBER_LINE = /^\s*(page\s*)?\d+(\s*(of|\/)\s*\d+)?\s*$/i;

  function readPdf(buf) {
    var ready = window.pdfjsLib
      ? Promise.resolve()
      : loadScript('vendor/pdf.min.js').then(function () {
        // Loading the worker as a plain script lets pdf.js run on the main
        // thread, which also works when index.html is opened via file://.
        return loadScript('vendor/pdf.worker.min.js');
      });
    return ready.then(function () {
      window.pdfjsLib.GlobalWorkerOptions.workerSrc = 'vendor/pdf.worker.min.js';
      return window.pdfjsLib.getDocument({ data: new Uint8Array(buf) }).promise;
    }).then(function (pdf) {
      var pages = [];
      var chain = Promise.resolve();
      for (var p = 1; p <= pdf.numPages; p++) {
        (function (n) {
          chain = chain.then(function () { return pdf.getPage(n); })
            .then(function (page) { return page.getTextContent(); })
            .then(function (content) { pages.push(pdfPageText(content.items)); });
        })(p);
      }
      return chain.then(function () { return pages.join('\n'); });
    });
  }

  function pdfPageText(items) {
    var text = '';
    var lastY = null;
    var lastH = 0;
    items.forEach(function (it) {
      if (typeof it.str !== 'string') return;
      var y = it.transform[5];
      var h = it.height || Math.abs(it.transform[3]) || 10;
      if (lastY !== null && Math.abs(y - lastY) > 1) {
        if (!/\n$/.test(text)) text += '\n';
        if (lastY - y > Math.max(h, lastH) * 1.8) text += '\n';
      }
      text += it.str;
      if (it.hasEOL) text += '\n';
      lastY = y;
      if (it.str.trim()) lastH = h;
    });
    return text.split('\n').filter(function (line) {
      return !PAGE_NUMBER_LINE.test(line);
    }).join('\n');
  }

  function readFile(file) {
    var ext = (file.name.split('.').pop() || '').toLowerCase();
    return file.arrayBuffer().then(function (buf) {
      if (ext === 'txt' || ext === 'md') return decodeText(buf);
      if (ext === 'docx') return readDocx(buf);
      if (ext === 'pdf') return readPdf(buf);
      if (ext === 'doc') throw new Error('不支持老版 .doc，请在 Word 里另存为 .docx 再上传');
      throw new Error('暂不支持 .' + ext + ' 格式，请上传 txt / docx / pdf');
    });
  }

  function setLoadMsg(msg, isError) {
    var el = $('loadMsg');
    el.textContent = msg || '';
    el.classList.toggle('error', !!isError);
  }

  function handleFile(file) {
    if (!file) return;
    setLoadMsg('正在读取「' + file.name + '」…');
    readFile(file).then(function (text) {
      var sentences = T.extractSentences(text);
      if (!sentences.length) {
        setLoadMsg('没有找到英文句子。如果是扫描版 PDF（图片），暂时读不出文字。', true);
        return;
      }
      setLoadMsg('');
      openDoc(file.name.replace(/\.[^.]+$/, ''), sentences);
    }).catch(function (err) {
      console.error(err);
      setLoadMsg('读取失败：' + (err && err.message ? err.message : err), true);
    });
  }

  // ---------- export / import ----------

  function exportProgress() {
    var docs = docIndex().map(function (d) { return store.get(docKey(d.id), null); }).filter(Boolean);
    if (!docs.length) {
      toast('还没有可以导出的进度');
      return;
    }
    var data = {
      app: 'english-listening',
      version: 1,
      exportedAt: Date.now(),
      settings: { rate: settings.rate, dictation: settings.dictation },
      docs: docs
    };
    var d = new Date();
    var name = '英语精听进度-' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) +
      '-' + pad(d.getHours()) + pad(d.getMinutes()) + '.json';
    var url = URL.createObjectURL(new Blob([JSON.stringify(data)], { type: 'application/json' }));
    var a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    setLoadMsg('已导出 ' + docs.length + ' 份文档的进度：' + name + '。到另一台电脑上点「导入进度」选这个文件即可。');
  }

  function importProgress(file) {
    if (!file) return;
    file.text().then(function (text) {
      var data = JSON.parse(text);
      if (!data || data.app !== 'english-listening' || !Array.isArray(data.docs)) {
        throw new Error('这不是英语精听导出的进度文件');
      }
      var updated = 0;
      var kept = 0;
      data.docs.forEach(function (d) {
        if (!d || !d.id || !Array.isArray(d.sentences) || !d.sentences.length) return;
        var local = store.get(docKey(d.id), null);
        if (local && (local.updatedAt || 0) > (d.updatedAt || 0)) {
          kept++;
          return;
        }
        normalizeDoc(d);
        d.updatedAt = d.updatedAt || Date.now();
        store.set(docKey(d.id), d);
        upsertIndex(d);
        updated++;
      });
      if (data.settings) {
        if (data.settings.rate) settings.rate = data.settings.rate;
        if (typeof data.settings.dictation === 'boolean') settings.dictation = data.settings.dictation;
        saveSettings();
        renderRate();
      }
      var msg = '导入完成：更新了 ' + updated + ' 份文档';
      if (kept) msg += '；' + kept + ' 份本机的记录更新，保持不变';
      setLoadMsg(msg);
      renderRecent();
    }).catch(function (err) {
      setLoadMsg('导入失败：' + (err instanceof SyntaxError ? '文件内容不完整或已损坏' : err.message), true);
    });
  }

  // ---------- documents ----------

  var doc = null;
  var reveal = 0; // 0 masked, 1 first-letter hint, 2 full text
  var session = newSession();
  var bookTab = 'all';

  function newSession() {
    return { plays: 0, peek: false, attempt: null, marking: false, tool: 'missed' };
  }

  function openDoc(name, sentences) {
    var id = T.hash(sentences.join('\n'));
    var saved = store.get(docKey(id), null);
    doc = normalizeDoc(saved || { id: id, sentences: sentences, index: 0, records: {}, book: null });
    doc.name = name;
    settings.lastDocId = id;
    saveSettings();
    saveDoc();
    showPractice();
  }

  function openSaved(id) {
    var saved = store.get(docKey(id), null);
    if (!saved) {
      deleteDoc(id);
      renderRecent();
      toast('这份文档的数据已经不在了');
      return;
    }
    doc = normalizeDoc(saved);
    settings.lastDocId = id;
    saveSettings();
    showPractice();
  }

  // ---------- records ----------

  function cur() { return doc.book ? doc.book.queue[doc.book.pos] : doc.index; }

  function sentence() { return doc.sentences[cur()]; }

  function attemptsOf(i) {
    var r = doc.records[i];
    return r && r.attempts ? r.attempts : [];
  }

  function colorOf(i) {
    var a = attemptsOf(i);
    return a.length ? a[a.length - 1].color : null;
  }

  function colorFor(plays, peek) {
    var c = plays >= 5 ? 'red' : (plays >= 2 ? 'orange' : 'green');
    return peek && c === 'green' ? 'orange' : c;
  }

  function pastAttempts() {
    return attemptsOf(cur()).filter(function (a) { return a !== session.attempt; });
  }

  // Marks to show: the ones being edited now, otherwise the latest attempt
  // that had any, so the user sees where they got stuck last time.
  function shownMarks() {
    if (session.attempt && session.attempt.failed) return session.attempt.marks;
    var past = pastAttempts();
    for (var k = past.length - 1; k >= 0; k--) {
      if (past[k].marks && past[k].marks.length) return past[k].marks;
    }
    return [];
  }

  function addAttempt(attempt) {
    var i = cur();
    if (!doc.records[i]) doc.records[i] = { attempts: [] };
    doc.records[i].attempts.push(attempt);
    session.attempt = attempt;
    saveDoc();
  }

  function gotIt() {
    if (session.attempt) return;
    if (session.plays === 0) {
      toast('先听一遍再判断');
      return;
    }
    addAttempt({
      plays: session.plays,
      peek: session.peek,
      color: colorFor(session.plays, session.peek),
      failed: false,
      marks: [],
      at: Date.now()
    });
    reveal = 2;
    renderPractice();
  }

  function deleteAttempt(attempt) {
    var i = cur();
    var list = attemptsOf(i);
    var k = list.indexOf(attempt);
    if (k === -1) return;
    list.splice(k, 1);
    if (!list.length) delete doc.records[i];
    if (attempt === session.attempt) {
      session.attempt = null;
      session.marking = false;
    }
    saveDoc();
    renderPractice();
  }

  function missedIt() {
    if (session.attempt) return;
    addAttempt({
      plays: session.plays,
      peek: session.peek,
      color: 'red',
      failed: true,
      marks: shownMarks().map(function (m) { return Object.assign({}, m); }),
      at: Date.now()
    });
    reveal = 2;
    session.marking = true;
    session.tool = 'missed';
    renderPractice();
  }

  function toggleWordMark(w) {
    var marks = session.attempt.marks;
    var k = marks.findIndex(function (m) { return m.w === w; });
    if (k !== -1 && marks[k].type === session.tool) marks.splice(k, 1);
    else if (k !== -1) marks[k].type = session.tool;
    else marks.push({ w: w, type: session.tool });
    saveDoc();
    renderPractice();
  }

  function toggleGapMark(g) {
    var marks = session.attempt.marks;
    var k = marks.findIndex(function (m) { return m.gap === g; });
    if (k !== -1) marks.splice(k, 1);
    else marks.push({ gap: g, type: 'linking' });
    saveDoc();
    renderPractice();
  }

  function attemptLabel(a) {
    return COLOR_SHORT[a.color] + a.plays;
  }

  // ---------- views ----------

  function showSection(id) {
    ['home', 'practice', 'book'].forEach(function (s) { $(s).hidden = s !== id; });
    $('backBtn').hidden = id === 'home';
    $('docName').textContent = doc && id !== 'home' ? doc.name : '';
  }

  function showHome() {
    stopSpeech();
    doc = null;
    settings.lastDocId = '';
    saveSettings();
    showSection('home');
    renderRecent();
  }

  function showPractice() {
    showSection('practice');
    $('jumpInput').max = doc.sentences.length;
    enterSentence();
  }

  function renderRecent() {
    var list = docIndex();
    $('recentWrap').hidden = list.length === 0;
    $('recentList').innerHTML = list.map(function (d) {
      var meta = '听到第 ' + (d.index + 1) + ' / ' + d.count + ' 句';
      var c = d.colors || {};
      if (c.red || c.orange || c.green) {
        meta += ' · 红 ' + (c.red || 0) + ' · 橙 ' + (c.orange || 0) + ' · 绿 ' + (c.green || 0);
      }
      meta += ' · ' + formatTime(d.updatedAt);
      return '<li data-id="' + escapeHtml(d.id) + '">' +
        '<div class="r-main"><div class="r-name">' + escapeHtml(d.name) + '</div>' +
        '<div class="r-meta">' + meta + '</div></div>' +
        '<button class="r-del" title="删除" data-del="' + escapeHtml(d.id) + '">×</button></li>';
    }).join('');
  }

  // ---------- practice ----------

  function canMove(step) {
    if (doc.book) {
      var p = doc.book.pos + step;
      return p >= 0 && p < doc.book.queue.length;
    }
    var i = doc.index + step;
    return i >= 0 && i < doc.sentences.length;
  }

  function move(step) {
    if (!canMove(step)) {
      if (step > 0 && doc.book) {
        var filter = doc.book.filter;
        doc.book = null;
        saveDoc();
        toast('这一组刷完了');
        showBook(filter);
      }
      return;
    }
    if (doc.book) doc.book.pos += step;
    else doc.index += step;
    enterSentence();
  }

  function enterSentence() {
    stopSpeech();
    reveal = 0;
    session = newSession();
    $('dictInput').value = '';
    $('dictResult').innerHTML = '';
    saveDoc();
    renderPractice();
  }

  function renderPractice() {
    var i = cur();
    if (doc.book) {
      var tab = BOOK_TABS.filter(function (t) { return t.id === doc.book.filter; })[0];
      $('posText').textContent = '错题本 · ' + tab.label + ' ' + (doc.book.pos + 1) + ' / ' +
        doc.book.queue.length + ' · 原文第 ' + (i + 1) + ' 句';
      $('progressBar').style.width = ((doc.book.pos + 1) / doc.book.queue.length * 100) + '%';
    } else {
      $('posText').textContent = '第 ' + (i + 1) + ' / ' + doc.sentences.length + ' 句';
      $('progressBar').style.width = ((i + 1) / doc.sentences.length * 100) + '%';
    }
    $('bookBtn').hidden = !!doc.book;
    $('exitBookBtn').hidden = !doc.book;
    $('jumpWrap').hidden = !!doc.book;

    renderLastInfo();
    renderSentence();
    renderJudge();
    renderHistory();

    $('prevBtn').disabled = !canMove(-1);
    var atBookEnd = doc.book && !canMove(1);
    $('nextBtn').disabled = !doc.book && !canMove(1);
    $('nextBtn').textContent = atBookEnd ? '刷完了，回错题本 →' : '下一句 →';

    $('dictToggle').checked = settings.dictation;
    $('dictPanel').hidden = !settings.dictation;
    updatePlayer();
  }

  function renderLastInfo() {
    var past = pastAttempts();
    if (!past.length) {
      $('lastInfo').textContent = '第一次练这句';
      return;
    }
    var last = past[past.length - 1];
    var html = '<span class="dot ' + last.color + '"></span>上次：' +
      (last.failed ? '没听懂（播了 ' + last.plays + ' 遍）' : COLOR_NAME[last.color] + ' · ' + last.plays + ' 遍' + (last.peek ? '，看过答案' : ''));
    if (past.length > 1) {
      html += ' · 练过 ' + past.length + ' 次：' + past.map(function (a) {
        return '<span class="c-' + a.color + '">' + attemptLabel(a) + '</span>';
      }).join(' → ');
    }
    $('lastInfo').innerHTML = html;
  }

  function wordsHtml(level, marks, interactive) {
    var tokens = sentence().split(' ');
    var wordMark = {};
    var linked = {};
    marks.forEach(function (m) {
      if (m.type === 'linking') linked[m.gap] = true;
      else wordMark[m.w] = m.type;
    });
    var html = '';
    tokens.forEach(function (t, i) {
      var text = escapeHtml(level === 1 ? T.hintText(t) : t);
      if (wordMark[i]) text = '<ruby class="mk">' + text + '<rt>' + MARK_LABEL[wordMark[i]] + '</rt></ruby>';
      html += '<span class="tok" data-w="' + i + '">' + text + '</span>';
      if (i === tokens.length - 1) return;
      if (linked[i]) html += '<span class="gap linked" data-gap="' + i + '" title="连读">‿</span>';
      else if (interactive) html += ' <span class="gap" data-gap="' + i + '" title="标为连读">○</span> ';
      else html += ' ';
    });
    return '<div class="words' + (level === 1 ? ' hint' : '') + '">' + html + '</div>';
  }

  function renderSentence() {
    var box = $('sentenceBox');
    var marks = shownMarks();
    box.classList.toggle('marking', session.marking);
    if (session.marking) {
      box.innerHTML = wordsHtml(2, marks, true);
    } else if (reveal === 0) {
      var sub = marks.length
        ? '上次有 ' + marks.length + ' 处卡点，揭开后会标红'
        : '听不出来再看提示';
      box.innerHTML = '<div class="mask">已遮住，先听<small>' + sub + '</small></div>';
    } else {
      box.innerHTML = wordsHtml(reveal, marks, false);
    }

    $('markTools').hidden = !session.marking;
    Array.prototype.forEach.call(document.querySelectorAll('[data-tool]'), function (b) {
      b.classList.toggle('active', b.dataset.tool === session.tool);
    });
    $('markLegend').hidden = session.marking || reveal === 0 || !marks.length;
    $('markDoneBtn').hidden = !session.marking;
    $('hintBtn').hidden = session.marking || reveal >= 1;
    $('revealBtn').hidden = session.marking || reveal >= 2;
    $('maskBtn').hidden = session.marking || reveal === 0;
  }

  function renderJudge() {
    var text = '本次已播 <b>' + session.plays + '</b> 遍';
    if (session.peek && !session.attempt) text += ' · 看过答案，最多算橙色';
    $('playCount').innerHTML = text;
    $('countTools').hidden = !!session.attempt;
    $('minusBtn').disabled = session.plays === 0;
    $('resetCountBtn').disabled = session.plays === 0;

    var a = session.attempt;
    $('judgeButtons').hidden = !!a;
    $('judgeResult').hidden = !a;
    $('gotItBtn').disabled = session.plays === 0;
    $('gotItBtn').title = session.plays === 0 ? '先听一遍再判断' : '';
    if (!a) return;

    var badge = $('judgeBadge');
    badge.className = 'badge ' + a.color;
    if (a.failed) {
      badge.textContent = '没听懂 · 记为红色' + (a.marks.length ? ' · 卡点 ' + a.marks.length + ' 处' : '');
    } else {
      badge.textContent = '听懂了 · ' + COLOR_NAME[a.color] + '（' + a.plays + ' 遍' + (a.peek ? '，看过答案' : '') + '）';
    }
    $('editMarksBtn').hidden = !a.failed || session.marking;
  }

  function attemptText(a) {
    if (a.failed) {
      return '没听懂 · 播了 ' + a.plays + ' 遍' + (a.marks.length ? ' · 卡点 ' + a.marks.length + ' 处' : '');
    }
    return '听懂了 · ' + COLOR_NAME[a.color] + ' · ' + a.plays + ' 遍' + (a.peek ? ' · 看过答案' : '');
  }

  function renderHistory() {
    var attempts = attemptsOf(cur());
    $('historyPanel').hidden = !session.attempt;
    if (!session.attempt) return;
    var html = '';
    for (var k = attempts.length - 1; k >= 0; k--) {
      var a = attempts[k];
      html += '<li><span class="dot ' + a.color + '"></span>' +
        '<span class="h-no">第 ' + (k + 1) + ' 次</span>' +
        '<span class="h-text">' + attemptText(a) + '</span>' +
        (a === session.attempt ? '<span class="h-now">本次</span>' : '') +
        '<span class="h-time">' + formatTime(a.at) + '</span>' +
        '<button class="h-del" data-k="' + k + '" title="删除这条记录">×</button></li>';
    }
    $('historyList').innerHTML = html;
  }

  function setReveal(level, countsAsPeek) {
    reveal = level;
    if (level > 0 && countsAsPeek !== false && !session.attempt) session.peek = true;
    renderSentence();
    renderJudge();
  }

  function jump() {
    var n = parseInt($('jumpInput').value, 10);
    $('jumpInput').value = '';
    if (!(n >= 1 && n <= doc.sentences.length)) {
      toast('请输入 1 到 ' + doc.sentences.length + ' 之间的数字');
      return;
    }
    doc.index = n - 1;
    enterSentence();
  }

  // ---------- mistake book ----------

  function bookItems(filter) {
    var out = [];
    for (var i = 0; i < doc.sentences.length; i++) {
      var c = colorOf(i);
      if (c && (filter === 'all' || c === filter)) out.push(i);
    }
    return out;
  }

  function showBook(tab) {
    stopSpeech();
    if (tab) bookTab = tab;
    else if (bookItems('red').length) bookTab = 'red';
    showSection('book');
    renderBook();
  }

  function renderBook() {
    $('bookTabs').innerHTML = BOOK_TABS.map(function (t) {
      return '<button class="chip' + (t.id === bookTab ? ' active' : '') + '" data-tab="' + t.id + '">' +
        (t.id === 'all' ? '' : '<span class="dot ' + t.id + '"></span>') +
        t.label + '（' + bookItems(t.id).length + '）</button>';
    }).join('');

    var items = bookItems(bookTab);
    var startBtn = $('bookStartBtn');
    startBtn.disabled = !items.length;
    startBtn.textContent = '刷这 ' + items.length + ' 句（每句从 0 遍重新计）';

    var showText = $('bookShowText').checked;
    $('bookList').innerHTML = items.map(function (i, pos) {
      var a = attemptsOf(i);
      var last = a[a.length - 1];
      var marks = 0;
      for (var k = a.length - 1; k >= 0; k--) {
        if (a[k].marks && a[k].marks.length) { marks = a[k].marks.length; break; }
      }
      var meta = '最近：' + (last.failed ? '没听懂' : COLOR_NAME[last.color]) + ' · ' + last.plays + ' 遍';
      if (marks) meta += ' · 卡点 ' + marks + ' 处';
      if (a.length > 1) meta += ' · 练过 ' + a.length + ' 次：' + a.map(attemptLabel).join(' → ');
      return '<li data-pos="' + pos + '"><span class="dot ' + last.color + '"></span>' +
        '<span class="b-no">第 ' + (i + 1) + ' 句</span><div class="b-main">' +
        (showText ? '<div class="b-text">' + escapeHtml(doc.sentences[i]) + '</div>' : '') +
        '<div class="b-meta">' + meta + '</div></div></li>';
    }).join('');

    var empty = $('bookEmpty');
    empty.hidden = items.length > 0;
    empty.textContent = bookTab === 'all'
      ? '还没有练习记录。听完一句后点「听懂了」或「没听懂」，就会记到这里。'
      : '这一栏还没有句子';
  }

  function startBook(pos) {
    var items = bookItems(bookTab);
    if (!items.length) return;
    doc.book = { filter: bookTab, queue: items, pos: pos || 0 };
    showPractice();
  }

  function exitBook() {
    doc.book = null;
    enterSentence();
  }

  // ---------- dictation ----------

  function check() {
    var typed = $('dictInput').value;
    if (!typed.trim()) {
      toast('先写下你听到的内容');
      return;
    }
    var r = T.compare(sentence(), typed);
    var html = '<div class="score">听对 ' + r.correct + ' / ' + r.total + ' 个词 · <span class="pct">' + r.accuracy + '%</span></div>';
    html += '<div class="diff">';
    r.units.forEach(function (u) {
      u.extras.forEach(function (x) { html += '<del>' + escapeHtml(x) + '</del>'; });
      html += '<span class="w ' + u.status + '">' + escapeHtml(u.text) + '</span> ';
    });
    r.trailing.forEach(function (x) { html += '<del>' + escapeHtml(x) + '</del>'; });
    html += '</div><div class="legend">绿色＝听对了，红色＝没写出来，灰色划线＝多写或写错的词</div>';
    $('dictResult').innerHTML = html;
    // A fully correct dictation proves the sentence was understood by ear.
    setReveal(2, r.accuracy < 100);
  }

  // ---------- speech ----------

  var NOVELTY_VOICES = new Set([
    'Albert', 'Bad News', 'Bahh', 'Bells', 'Boing', 'Bubbles', 'Cellos', 'Good News',
    'Jester', 'Organ', 'Superstar', 'Trinoids', 'Whisper', 'Wobble', 'Zarvox'
  ]);
  var ACCENTS = {
    'en-US': '美式', 'en-GB': '英式', 'en-AU': '澳式', 'en-IN': '印度', 'en-IE': '爱尔兰',
    'en-ZA': '南非', 'en-CA': '加拿大', 'en-NZ': '新西兰', 'en-SG': '新加坡'
  };
  var voices = [];

  // status: "idle" | "playing" | "paused". Pausing cancels the utterance and
  // remembers the last spoken word, because speechSynthesis.pause() is
  // unreliable across browsers and cannot change speed mid-sentence.
  var speech = { status: 'idle', utter: null, boundary: 0, resumeAt: 0 };

  function langOf(v) { return (v.lang || '').replace('_', '-'); }

  function loadVoices() {
    if (!synth) return;
    var order = ['en-US', 'en-GB'];
    voices = synth.getVoices().filter(function (v) {
      return /^en([-_]|$)/i.test(v.lang) && !NOVELTY_VOICES.has(v.name.replace(/\s*\(.*\)$/, ''));
    }).sort(function (a, b) {
      if (a.localService !== b.localService) return a.localService ? -1 : 1;
      var ra = order.indexOf(langOf(a)), rb = order.indexOf(langOf(b));
      ra = ra === -1 ? 9 : ra; rb = rb === -1 ? 9 : rb;
      if (ra !== rb) return ra - rb;
      return a.name.localeCompare(b.name);
    });

    var select = $('voiceSelect');
    if (!voices.length) {
      select.innerHTML = '<option value="">系统默认</option>';
      return;
    }
    if (!voices.some(function (v) { return v.voiceURI === settings.voiceURI; })) {
      var preferred = voices.filter(function (v) { return /^Samantha/.test(v.name); })[0] ||
        voices.filter(function (v) { return langOf(v) === 'en-US'; })[0] ||
        voices[0];
      settings.voiceURI = preferred.voiceURI;
    }
    select.innerHTML = voices.map(function (v) {
      var accent = ACCENTS[langOf(v)] || langOf(v);
      var label = v.name + ' · ' + accent + (v.localService ? '' : '（在线）');
      return '<option value="' + escapeHtml(v.voiceURI) + '">' + escapeHtml(label) + '</option>';
    }).join('');
    select.value = settings.voiceURI;
  }

  function currentVoice() {
    return voices.filter(function (v) { return v.voiceURI === settings.voiceURI; })[0] || null;
  }

  function speakFrom(pos) {
    var text = sentence();
    if (pos > 0 && !text.slice(pos).trim()) pos = 0;
    var u = new SpeechSynthesisUtterance(text.slice(pos));
    var v = currentVoice();
    if (v) { u.voice = v; u.lang = v.lang; } else { u.lang = 'en-US'; }
    u.rate = settings.rate;
    u.onboundary = function (e) {
      if (speech.utter === u && (!e.name || e.name === 'word')) speech.boundary = pos + e.charIndex;
    };
    u.onend = function () {
      if (speech.utter !== u) return;
      speech.utter = null;
      speech.status = 'idle';
      speech.resumeAt = 0;
      updatePlayer();
    };
    u.onerror = function (e) {
      if (speech.utter !== u) return;
      speech.utter = null;
      speech.status = 'idle';
      updatePlayer();
      if (e.error !== 'interrupted' && e.error !== 'canceled') toast('播放失败：' + e.error);
    };

    speech.utter = u;
    speech.boundary = pos;
    speech.status = 'playing';
    if (synth.speaking || synth.pending) {
      synth.cancel();
      setTimeout(function () { if (speech.utter === u) synth.speak(u); }, 60);
    } else {
      synth.speak(u);
    }
    updatePlayer();
  }

  function playFromStart() {
    session.plays++;
    speakFrom(0);
    renderJudge();
  }

  function adjustPlays(toZero) {
    if (session.attempt || session.plays === 0) return;
    stopSpeech();
    session.plays = toZero ? 0 : session.plays - 1;
    renderJudge();
  }

  function pauseSpeech() {
    speech.resumeAt = speech.boundary;
    speech.utter = null;
    speech.status = 'paused';
    synth.cancel();
    updatePlayer();
  }

  function stopSpeech() {
    if (!synth) return;
    speech.utter = null;
    speech.status = 'idle';
    speech.resumeAt = 0;
    synth.cancel();
    updatePlayer();
  }

  function togglePlay() {
    if (!synth) return;
    if (speech.status === 'playing') pauseSpeech();
    else if (speech.status === 'paused') speakFrom(speech.resumeAt);
    else playFromStart();
  }

  function restart() {
    if (!synth) return;
    playFromStart();
  }

  function applySpeechChange() {
    if (speech.status === 'playing') speakFrom(speech.boundary);
  }

  function updatePlayer() {
    var btn = $('playBtn');
    btn.textContent = speech.status === 'playing' ? '❚❚ 暂停' : (speech.status === 'paused' ? '▶ 继续' : '▶ 播放');
    btn.classList.toggle('playing', speech.status === 'playing');
  }

  function setRate(rate) {
    settings.rate = Math.round(rate * 100) / 100;
    saveSettings();
    renderRate();
    applySpeechChange();
  }

  function formatRate(r) { return r.toFixed(2).replace(/0$/, '') + 'x'; }

  function renderRate() {
    $('rateInput').value = settings.rate;
    $('rateVal').textContent = formatRate(settings.rate);
    Array.prototype.forEach.call(document.querySelectorAll('[data-rate]'), function (b) {
      b.classList.toggle('active', parseFloat(b.dataset.rate) === settings.rate);
    });
  }

  // ---------- events ----------

  function bind() {
    $('fileInput').addEventListener('change', function (e) {
      handleFile(e.target.files[0]);
      e.target.value = '';
    });
    var dz = $('dropzone');
    ['dragenter', 'dragover'].forEach(function (t) {
      dz.addEventListener(t, function (e) { e.preventDefault(); dz.classList.add('drag'); });
    });
    ['dragleave', 'drop'].forEach(function (t) {
      dz.addEventListener(t, function (e) { e.preventDefault(); dz.classList.remove('drag'); });
    });
    dz.addEventListener('drop', function (e) { handleFile(e.dataTransfer.files[0]); });

    $('pasteBtn').addEventListener('click', function () {
      var sentences = T.extractSentences($('pasteText').value);
      if (!sentences.length) {
        setLoadMsg('没有找到英文句子', true);
        return;
      }
      setLoadMsg('');
      $('pasteText').value = '';
      openDoc('粘贴的文本 ' + formatTime(Date.now()), sentences);
    });

    $('recentList').addEventListener('click', function (e) {
      var del = e.target.getAttribute('data-del');
      if (del) {
        e.stopPropagation();
        if (confirm('删除这份文档和它的练习记录？')) {
          deleteDoc(del);
          renderRecent();
        }
        return;
      }
      var li = e.target.closest('li');
      if (li) openSaved(li.getAttribute('data-id'));
    });

    $('exportBtn').addEventListener('click', exportProgress);
    $('importInput').addEventListener('change', function (e) {
      importProgress(e.target.files[0]);
      e.target.value = '';
    });

    $('backBtn').addEventListener('click', showHome);

    $('hintBtn').addEventListener('click', function () { setReveal(1); });
    $('revealBtn').addEventListener('click', function () { setReveal(2); });
    $('maskBtn').addEventListener('click', function () { setReveal(0); });
    $('jumpInput').addEventListener('change', jump);

    $('prevBtn').addEventListener('click', function () { move(-1); });
    $('nextBtn').addEventListener('click', function () { move(1); });

    $('gotItBtn').addEventListener('click', gotIt);
    $('missedItBtn').addEventListener('click', missedIt);
    $('againBtn').addEventListener('click', enterSentence);
    $('historyList').addEventListener('click', function (e) {
      var b = e.target.closest('[data-k]');
      if (!b) return;
      var a = attemptsOf(cur())[parseInt(b.dataset.k, 10)];
      if (!a) return;
      var msg = a === session.attempt
        ? '删除本次记录？删除后可以重新选「听懂了」或「没听懂」。'
        : '删除这条记录？';
      if (confirm(msg)) deleteAttempt(a);
    });
    $('editMarksBtn').addEventListener('click', function () {
      session.marking = true;
      reveal = 2;
      renderPractice();
    });
    $('markDoneBtn').addEventListener('click', function () {
      session.marking = false;
      renderPractice();
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-tool]'), function (b) {
      b.addEventListener('click', function () {
        session.tool = b.dataset.tool;
        renderSentence();
      });
    });
    $('sentenceBox').addEventListener('click', function (e) {
      if (!session.marking) return;
      var gap = e.target.closest('[data-gap]');
      if (gap) { toggleGapMark(parseInt(gap.dataset.gap, 10)); return; }
      var tok = e.target.closest('[data-w]');
      if (tok) toggleWordMark(parseInt(tok.dataset.w, 10));
    });

    $('bookBtn').addEventListener('click', function () { showBook(); });
    $('exitBookBtn').addEventListener('click', exitBook);
    $('bookBackBtn').addEventListener('click', function () { showSection('practice'); renderPractice(); });
    $('bookTabs').addEventListener('click', function (e) {
      var b = e.target.closest('[data-tab]');
      if (!b) return;
      bookTab = b.dataset.tab;
      renderBook();
    });
    $('bookStartBtn').addEventListener('click', function () { startBook(0); });
    $('bookShowText').addEventListener('change', renderBook);
    $('bookList').addEventListener('click', function (e) {
      var li = e.target.closest('[data-pos]');
      if (li) startBook(parseInt(li.dataset.pos, 10));
    });

    $('playBtn').addEventListener('click', togglePlay);
    $('restartBtn').addEventListener('click', restart);
    $('minusBtn').addEventListener('click', function () { adjustPlays(false); });
    $('resetCountBtn').addEventListener('click', function () { adjustPlays(true); });
    $('rateInput').addEventListener('input', function (e) {
      $('rateVal').textContent = formatRate(parseFloat(e.target.value));
    });
    $('rateInput').addEventListener('change', function (e) { setRate(parseFloat(e.target.value)); });
    Array.prototype.forEach.call(document.querySelectorAll('[data-rate]'), function (b) {
      b.addEventListener('click', function () { setRate(parseFloat(b.dataset.rate)); });
    });
    $('voiceSelect').addEventListener('change', function (e) {
      settings.voiceURI = e.target.value;
      saveSettings();
      applySpeechChange();
    });

    $('dictToggle').addEventListener('change', function (e) {
      settings.dictation = e.target.checked;
      saveSettings();
      $('dictPanel').hidden = !settings.dictation;
      if (settings.dictation) $('dictInput').focus();
    });
    $('checkBtn').addEventListener('click', check);
    $('retryBtn').addEventListener('click', function () {
      $('dictInput').value = '';
      $('dictResult').innerHTML = '';
      setReveal(0);
      $('dictInput').focus();
    });
    $('dictInput').addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        check();
      }
    });

    window.addEventListener('beforeunload', function () { if (synth) synth.cancel(); });
  }

  // ---------- start ----------

  function init() {
    bind();
    renderRate();
    if (!synth || typeof SpeechSynthesisUtterance === 'undefined') {
      $('speechWarning').hidden = false;
    } else {
      loadVoices();
      if (typeof synth.addEventListener === 'function') synth.addEventListener('voiceschanged', loadVoices);
      else synth.onvoiceschanged = loadVoices;
    }
    if (settings.lastDocId && store.get(docKey(settings.lastDocId), null)) {
      openSaved(settings.lastDocId);
    } else {
      showHome();
    }
  }

  init();
})();
