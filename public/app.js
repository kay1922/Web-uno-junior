'use strict';

const $ = (id) => document.getElementById(id);

let ws = null;
let state = null;
let pendingWildId = null;
let prevTurnSeq = -1;
let joined = false;        // получили ли мы хоть одно состояние (т.е. реально вошли)
let joinErrorShown = false; // показали ли ошибку входа, чтобы не перетирать её

// ---------- Подключение ----------
function connect(name, room) {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const sock = new WebSocket(`${proto}://${location.host}`);
  ws = sock;

  sock.addEventListener('open', () => {
    sock.send(JSON.stringify({ type: 'join', name, room }));
  });

  sock.addEventListener('message', (ev) => {
    if (ws !== sock) return; // игнорируем устаревшее соединение
    let msg;
    try { msg = JSON.parse(ev.data); } catch (_) { return; }
    onMessage(msg);
  });

  sock.addEventListener('close', () => {
    if (ws !== sock) return; // это закрылось старое соединение — игнорируем
    if (joined) {
      // были в игре — переподключаемся (например после обрыва интернета)
      toast('Соединение потеряно. Переподключаюсь…');
      setTimeout(() => connect(name, room), 1500);
    } else if (!joinErrorShown) {
      // не смогли даже войти и сервер не объяснил причину
      showJoinError('Не удалось подключиться к серверу. Попробуй ещё раз.');
    }
  });

  sock.addEventListener('error', () => {});
}

function onMessage(msg) {
  switch (msg.type) {
    case 'state':
      joined = true;
      $('queue-overlay').classList.add('hidden'); // если ждали в очереди — вышли из неё
      state = msg;
      showGame();
      render();
      break;
    case 'queued':
      joined = true; // приняты в комнату (в очередь) — при обрыве переподключаемся
      showQueue(msg);
      break;
    case 'error':
      if (joined) {
        // ошибка по ходу игры — обычный тост
        toast(msg.message);
      } else {
        // не вошли (игра уже идёт / лобби заполнено) — показываем на экране входа
        showJoinError(msg.message);
      }
      break;
    case 'log':
      toast(msg.text);
      break;
    case 'needColor':
      pendingWildId = msg.cardId;
      $('color-picker').classList.remove('hidden');
      break;
    case 'notice':
      showNotice(msg);
      break;
  }
}

function showQueue(msg) {
  $('join-screen').classList.add('hidden');
  $('game-screen').classList.remove('hidden');
  $('queue-overlay').classList.remove('hidden');
  const hint = $('queue-hint');
  hint.textContent = msg.total > 1
    ? `Твоя позиция в очереди: ${msg.position} из ${msg.total}`
    : 'Ты следующий(ая) на вход';
}

function showJoinError(text) {
  joinErrorShown = true;
  $('join-error').textContent = text;
  // вернуть на экран входа, если вдруг успели переключиться
  $('game-screen').classList.add('hidden');
  $('join-screen').classList.remove('hidden');
}

// ---------- Экраны ----------
function showGame() {
  $('join-screen').classList.add('hidden');
  $('game-screen').classList.remove('hidden');
}

// ---------- Рендер ----------
const COLOR_VAR = { red: 'var(--red)', yellow: 'var(--yellow)', green: 'var(--green)', blue: 'var(--blue)' };

function symbolFor(card) {
  if (card.kind === 'number') return `<div class="inner"><span class="big">${card.value}</span></div>`;
  if (card.kind === 'skip') return `<div class="inner"><span class="sym">⊘</span></div>`;
  if (card.kind === 'draw2') return `<div class="inner"><span class="plus2">+2</span></div>`;
  if (card.kind === 'wild') return `<div class="inner"><span class="sym">🌈</span></div>`;
  return '<div class="inner"></div>';
}

function cornerFor(card) {
  if (card.kind === 'number') return card.value;
  if (card.kind === 'skip') return '⊘';
  if (card.kind === 'draw2') return '+2';
  if (card.kind === 'wild') return '🌈';
  return '';
}

function cardEl(card, { playable } = {}) {
  const el = document.createElement('div');
  el.className = `card ${card.color || 'wild'}`;
  const c = cornerFor(card);
  el.innerHTML = `${symbolFor(card)}<span class="corner tl">${c}</span><span class="corner br">${c}</span>`;
  if (playable === true) el.classList.add('playable');
  if (playable === false) el.classList.add('disabled');
  return el;
}

function render() {
  if (!state) return;

  // лобби (игра не идёт и нет победителя) + список соперников
  renderLobby();
  renderOpponents();

  // индикатор хода
  const ti = $('turn-indicator');
  if (state.winner) {
    ti.textContent = '🏁';
    ti.classList.remove('you');
  } else if (state.yourTurn) {
    ti.textContent = 'Твой ход!';
    ti.classList.add('you');
  } else {
    ti.textContent = 'Ход соперника';
    ti.classList.remove('you');
  }

  // сброс (верхняя карта)
  const discard = $('discard');
  discard.innerHTML = '';
  discard.className = 'card discard-card';
  if (state.top) {
    const t = cardEl(state.top);
    discard.replaceWith(t);
    t.id = 'discard';
    t.classList.add('discard-card');
  }

  // активный цвет
  $('color-indicator').style.background = state.activeColor ? COLOR_VAR[state.activeColor] : '#555';

  // счётчик колоды + блокировка, когда уже взял карту и надо ходить
  $('deck-count').textContent = state.deckCount;
  $('deck').classList.toggle('locked', !!state.mustPlay);

  // рука
  const hand = $('hand');
  hand.innerHTML = '';
  const playableSet = new Set(state.playableIds || []);
  const sorted = [...(state.hand || [])].sort((a, b) => {
    const co = ['red', 'yellow', 'green', 'blue', null];
    const d = co.indexOf(a.color) - co.indexOf(b.color);
    if (d !== 0) return d;
    return (a.value || 99) - (b.value || 99);
  });
  for (const card of sorted) {
    const canUse = state.yourTurn && playableSet.has(card.id);
    const el = cardEl(card, { playable: state.yourTurn ? canUse : undefined });
    if (canUse) el.addEventListener('click', () => playCard(card));
    hand.appendChild(el);
  }

  // всплывающее окно при начале моего хода.
  // Срабатывает по смене turnSeq, поэтому показывается и когда ход вернулся
  // ко мне после ⊘/+2 (yourTurn всё время true, но начался новый ход).
  if (state.started && state.yourTurn && !state.winner && state.turnSeq !== prevTurnSeq) {
    showTurnPopup();
  }
  prevTurnSeq = state.turnSeq;

  // победа
  if (state.winner) {
    $('win-overlay').classList.remove('hidden');
    const iWon = state.winner.index === state.youIndex;
    $('win-emoji').textContent = iWon ? '🏆' : '😊';
    $('win-text').textContent = iWon ? 'Ты выиграл(а)!' : `Победил(а) ${state.winner.name}`;
    if (iWon) confetti();
  } else {
    $('win-overlay').classList.add('hidden');
  }
}

function renderLobby() {
  const inLobby = !state.started && !state.winner;
  $('lobby-overlay').classList.toggle('hidden', !inLobby);
  if (!inLobby) return;
  const ul = $('lobby-players');
  ul.innerHTML = '';
  for (const pl of state.players || []) {
    const li = document.createElement('li');
    const you = pl.index === state.youIndex ? ' (ты)' : '';
    const tag = pl.isBot ? `<span class="bot-tag">${diffLabel(pl.difficulty)}</span>` : '';
    li.innerHTML =
      `<span class="dot ${pl.connected ? 'online' : ''}"></span>` +
      `<span class="lobby-name">${escapeHtml(pl.name)}${you}</span>${tag}`;
    if (pl.isBot) {
      const x = document.createElement('button');
      x.className = 'remove-bot';
      x.textContent = '✖';
      x.title = 'Убрать компьютер';
      x.addEventListener('click', () => ws.send(JSON.stringify({ type: 'removeBot', index: pl.index })));
      li.appendChild(x);
    }
    ul.appendChild(li);
  }
  // кнопка добавления компьютера недоступна, когда мест нет
  $('add-bot-btn').disabled = state.playersCount >= state.maxPlayers;
  const needMore = state.playersCount < 2;
  let hint = needMore
    ? 'Нужен ещё хотя бы один игрок. Открой эту же ссылку на другом устройстве и войди в ту же комнату.'
    : `Игроков: ${state.playersCount} из ${state.maxPlayers}. Можно начинать или подождать ещё.`;
  if (state.queue && state.queue.length) hint += ` В очереди: ${state.queue.join(', ')}.`;
  $('lobby-hint').textContent = hint;
  const btn = $('start-btn');
  btn.disabled = !state.canStart;
  btn.textContent = state.canStart ? 'Начать игру' : 'Ждём игроков…';
}

function renderOpponents() {
  const box = $('opponents');
  box.innerHTML = '';
  for (const pl of state.players || []) {
    if (pl.index === state.youIndex) continue;
    const el = document.createElement('div');
    el.className = 'opp' + (pl.isCurrent ? ' current' : '');
    el.innerHTML =
      `<span class="dot ${pl.connected ? 'online' : ''}"></span>` +
      `<span class="opp-name">${escapeHtml(pl.name)}</span>` +
      `<span class="badge">${pl.count}</span>`;
    box.appendChild(el);
  }
}

function diffLabel(d) {
  return { easy: 'лёгкий', medium: 'средний', hard: 'сложный' }[d] || '';
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ---------- Действия ----------
function playCard(card, chosenColor) {
  if (card.kind === 'wild' && !chosenColor) {
    pendingWildId = card.id;
    $('color-picker').classList.remove('hidden');
    return;
  }
  ws.send(JSON.stringify({ type: 'play', cardId: card.id, chosenColor }));
}

$('deck').addEventListener('click', () => {
  if (state && state.yourTurn && !state.winner && !state.mustPlay) {
    ws.send(JSON.stringify({ type: 'draw' }));
  } else if (state && state.mustPlay) {
    toast('Ты уже взял карту — теперь сходи');
  }
});

document.querySelectorAll('.pick').forEach((btn) => {
  btn.addEventListener('click', () => {
    if (pendingWildId == null) return;
    ws.send(JSON.stringify({ type: 'play', cardId: pendingWildId, chosenColor: btn.dataset.color }));
    pendingWildId = null;
    $('color-picker').classList.add('hidden');
  });
});

$('restart-btn').addEventListener('click', () => {
  $('win-overlay').classList.add('hidden');
  ws.send(JSON.stringify({ type: 'restart' }));
});

$('start-btn').addEventListener('click', () => {
  ws.send(JSON.stringify({ type: 'start' }));
});

$('add-bot-btn').addEventListener('click', () => {
  ws.send(JSON.stringify({ type: 'addBot', difficulty: $('bot-difficulty').value }));
});

// ---------- Вход ----------
$('join-btn').addEventListener('click', join);
$('name-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('room-input').focus(); });
$('room-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') join(); });

function join() {
  const name = $('name-input').value.trim() || 'Игрок';
  const room = ($('room-input').value.trim() || 'family').toLowerCase();
  // запомнить для удобства
  try {
    localStorage.setItem('uno_name', name);
    localStorage.setItem('uno_room', room);
  } catch (_) {}
  // сброс состояния попытки входа
  joined = false;
  joinErrorShown = false;
  $('join-error').textContent = '';
  // закрыть предыдущее соединение, если было (его обработчики уже отвязаны проверкой ws !== sock)
  if (ws) { try { ws.close(); } catch (_) {} ws = null; }
  connect(name, room);
}

// автозаполнение
try {
  $('name-input').value = localStorage.getItem('uno_name') || '';
  $('room-input').value = localStorage.getItem('uno_room') || 'family';
} catch (_) {}

// ---------- Вспомогательное ----------
let toastTimer = null;
function toast(text) {
  const t = $('toast');
  t.textContent = text;
  t.classList.remove('hidden');
  t.style.opacity = '1';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    t.style.opacity = '0';
    setTimeout(() => t.classList.add('hidden'), 300);
  }, 2200);
}

let turnPopupTimer = null;
function showTurnPopup() {
  const p = $('turn-popup');
  p.classList.remove('hidden', 'fade');
  // перезапуск анимации
  const box = p.querySelector('.turn-popup-box');
  box.style.animation = 'none';
  void box.offsetWidth;
  box.style.animation = '';
  beep();
  clearTimeout(turnPopupTimer);
  turnPopupTimer = setTimeout(() => {
    p.classList.add('fade');
    setTimeout(() => p.classList.add('hidden'), 350);
  }, 1100);
}

// короткий звуковой сигнал (приятно для ребёнка, не обязателен)
let audioCtx = null;
function tone(f1, f2) {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    const o = audioCtx.createOscillator();
    const g = audioCtx.createGain();
    o.connect(g); g.connect(audioCtx.destination);
    o.type = 'sine';
    o.frequency.setValueAtTime(f1, audioCtx.currentTime);
    o.frequency.setValueAtTime(f2, audioCtx.currentTime + 0.1);
    g.gain.setValueAtTime(0.15, audioCtx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + 0.25);
    o.start();
    o.stop(audioCtx.currentTime + 0.25);
  } catch (_) {}
}
function beep() { tone(660, 880); }   // бодрый «динь» — твой ход
function buzz() { tone(420, 300); }   // нисходящий — тебя «наказали»

let noticeTimer = null;
function showNotice(msg) {
  $('notice-emoji').textContent = msg.emoji || '❗';
  $('notice-title').textContent = msg.title || '';
  $('notice-text').textContent = msg.text || '';
  const p = $('notice-popup');
  p.classList.remove('hidden', 'fade');
  const box = p.querySelector('.notice-box');
  box.style.animation = 'none';
  void box.offsetWidth;
  box.style.animation = '';
  buzz();
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => {
    p.classList.add('fade');
    setTimeout(() => p.classList.add('hidden'), 350);
  }, 2000);
}

function confetti() {
  const colors = ['#e53935', '#fdd835', '#43a047', '#1e88e5', '#ff9800'];
  for (let i = 0; i < 60; i++) {
    const c = document.createElement('div');
    c.className = 'confetti';
    c.style.left = Math.random() * 100 + 'vw';
    c.style.background = colors[Math.floor(Math.random() * colors.length)];
    c.style.transform = `rotate(${Math.random() * 360}deg)`;
    document.body.appendChild(c);
    const dur = 1500 + Math.random() * 1500;
    c.animate(
      [
        { top: '-10px', opacity: 1 },
        { top: '100vh', opacity: 0.9 },
      ],
      { duration: dur, easing: 'ease-in' }
    ).onfinish = () => c.remove();
  }
}
