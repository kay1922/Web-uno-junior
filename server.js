'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');

// ---------- Раздача статики ----------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const server = http.createServer((req, res) => {
  let urlPath = decodeURIComponent(req.url.split('?')[0]);
  if (urlPath === '/') urlPath = '/index.html';
  const filePath = path.join(PUBLIC_DIR, path.normalize(urlPath));
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404);
      return res.end('Not found');
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
    res.end(data);
  });
});

// ---------- Игровая логика ----------
const COLORS = ['red', 'yellow', 'green', 'blue'];

let cardSeq = 1;
function makeCard(color, kind, value) {
  return { id: cardSeq++, color, kind, value };
}

function buildDeck() {
  const deck = [];
  for (const color of COLORS) {
    // цифры 1..9, по две каждой
    for (let v = 1; v <= 9; v++) {
      deck.push(makeCard(color, 'number', v));
      deck.push(makeCard(color, 'number', v));
    }
    // спецкарты: по две на цвет
    deck.push(makeCard(color, 'skip', null));
    deck.push(makeCard(color, 'skip', null));
    deck.push(makeCard(color, 'draw2', null));
    deck.push(makeCard(color, 'draw2', null));
  }
  // смена цвета (wild) — без цвета, 4 штуки
  for (let i = 0; i < 4; i++) deck.push(makeCard(null, 'wild', null));
  return deck;
}

function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function canPlay(card, activeColor, topCard) {
  if (card.kind === 'wild') return true;
  if (card.color === activeColor) return true;
  if (card.kind === 'number' && topCard.kind === 'number' && card.value === topCard.value) return true;
  if (card.kind !== 'number' && card.kind === topCard.kind) return true;
  return false;
}

// ---------- Комнаты ----------
const MAX_PLAYERS = 4; // от 2 до 4 игроков
/** room = { players:[{id,name,ws,hand}], deck, discard, activeColor, turn, started, winner } */
const rooms = new Map();

function getRoom(code) {
  if (!rooms.has(code)) {
    rooms.set(code, {
      code,
      players: [],
      deck: [],
      discard: [],
      activeColor: null,
      turn: 0,
      turnSeq: 0, // растёт при КАЖДОМ новом ходе (в т.ч. при возврате к тому же игроку)
      started: false,
      winner: null,
      queue: [], // [{name, ws}] — ждут окончания текущей партии
    });
  }
  return rooms.get(code);
}

function drawFromDeck(room, n) {
  const out = [];
  for (let i = 0; i < n; i++) {
    if (room.deck.length === 0) {
      // перемешиваем сброс (кроме верхней карты) обратно в колоду
      const top = room.discard.pop();
      room.deck = shuffle(room.discard);
      room.discard = top ? [top] : [];
      if (room.deck.length === 0) break; // карты кончились совсем
    }
    out.push(room.deck.pop());
  }
  return out;
}

function startGame(room) {
  if (room.botTimer) { clearTimeout(room.botTimer); room.botTimer = null; }
  room.deck = shuffle(buildDeck());
  room.discard = [];
  room.winner = null;
  for (const p of room.players) p.hand = drawFromDeck(room, 7);
  // первая карта сброса — не wild (чтобы был стартовый цвет)
  let first = room.deck.pop();
  while (first.kind === 'wild') {
    room.deck.unshift(first);
    first = room.deck.pop();
  }
  room.discard.push(first);
  room.activeColor = first.color;
  room.started = true;
  beginTurn(room, 0); // первый ход — увеличиваем счётчик, чтобы сработало окно «Твой ход»
}

function topCard(room) {
  return room.discard[room.discard.length - 1];
}

// следующий игрок по кругу (на steps вперёд)
function nextIndex(room, from, steps = 1) {
  const n = room.players.length;
  return (from + steps) % n;
}

// начать НОВЫЙ ход: назначить игрока и увеличить счётчик ходов
// (счётчик меняется даже если ход вернулся к тому же игроку — например после ⊘/+2)
function beginTurn(room, index) {
  room.turn = index;
  room.turnSeq++;
  room.hasDrawn = false; // новый ход — карту в этом ходу ещё не брали
}

function isConnected(p) {
  return !!(p.ws && p.ws.readyState === p.ws.OPEN);
}

function broadcastState(room) {
  const top = topCard(room);
  // общий список игроков (в порядке хода)
  const roster = room.players.map((p, i) => ({
    index: i,
    name: p.name,
    count: p.hand ? p.hand.length : 0,
    connected: p.isBot ? true : isConnected(p), // бот всегда «на месте»
    isCurrent: room.started && !room.winner && room.turn === i,
    isBot: !!p.isBot,
    difficulty: p.difficulty || null,
  }));

  for (let i = 0; i < room.players.length; i++) {
    const p = room.players[i];
    if (!isConnected(p)) continue;
    const payload = {
      type: 'state',
      started: room.started,
      youIndex: i,
      yourName: p.name,
      hand: room.started ? p.hand : [],
      activeColor: room.activeColor,
      top: top || null,
      yourTurn: room.started && room.turn === i && !room.winner,
      mustPlay: room.started && !room.winner && room.turn === i && !!room.hasDrawn,
      currentIndex: room.started && !room.winner ? room.turn : -1,
      turnSeq: room.turnSeq,
      players: roster,
      queue: room.queue.map((q) => q.name),
      playersCount: room.players.length,
      maxPlayers: MAX_PLAYERS,
      canStart: !room.started && room.players.length >= 2,
      deckCount: room.deck.length,
      winner: room.winner, // null | { index, name }
    };
    if (room.started) {
      payload.playableIds = top
        ? p.hand.filter((c) => canPlay(c, room.activeColor, top)).map((c) => c.id)
        : [];
    }
    send(p.ws, payload);
  }

  scheduleBot(room); // если сейчас ходит компьютер — запланировать его ход с задержкой
}

function send(ws, obj) {
  try {
    ws.send(JSON.stringify(obj));
  } catch (_) {}
}

// сообщить ждущим в очереди их позицию
function sendQueued(room) {
  room.queue.forEach((q, i) => {
    if (q.ws && q.ws.readyState === q.ws.OPEN) {
      send(q.ws, { type: 'queued', position: i + 1, total: room.queue.length });
    }
  });
}

// перевести ждущих из очереди в игроки (вызывается по окончании партии)
function promoteQueue(room) {
  while (room.queue.length > 0 && room.players.length < MAX_PLAYERS) {
    const q = room.queue.shift();
    room.players.push({ id: room.players.length, name: q.name, ws: q.ws, hand: [] });
    notify(room, `${q.name} присоединился(ась) из очереди 🎉`);
  }
  sendQueued(room); // обновить позиции тем, кто ещё ждёт (если очередь не вместилась)
}

function notify(room, text) {
  for (const p of room.players) {
    if (p.ws && p.ws.readyState === p.ws.OPEN) send(p.ws, { type: 'log', text });
  }
}

// ---------- WebSocket ----------
const wss = new WebSocketServer({ server });

// heartbeat: раз в 30с пингуем клиентов; кто не ответил — отключаем,
// чтобы зависшее соединение (например после обрыва интернета) освободило место
function heartbeat() {
  this.isAlive = true;
}
const heartbeatTimer = setInterval(() => {
  wss.clients.forEach((ws) => {
    if (ws.isAlive === false) return ws.terminate();
    ws.isAlive = false;
    try { ws.ping(); } catch (_) {}
  });
}, 30000);
wss.on('close', () => clearInterval(heartbeatTimer));

wss.on('connection', (ws) => {
  ws.meta = { room: null, index: -1 };
  ws.isAlive = true;
  ws.on('pong', heartbeat);

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch (_) {
      return;
    }
    handleMessage(ws, msg);
  });

  ws.on('close', () => {
    const { room } = ws.meta;
    if (!room) return;
    const idx = room.players.findIndex((pl) => pl.ws === ws);
    if (idx !== -1) {
      if (room.started) {
        // в игре сохраняем место — игрок может переподключиться по имени
        room.players[idx].ws = null;
      } else {
        // в лобби просто убираем игрока, чтобы освободить место
        const left = room.players[idx];
        room.players.splice(idx, 1);
        notify(room, `${left.name} вышел из лобби`);
      }
      broadcastState(room);
    } else {
      // мог быть в очереди
      const qi = room.queue.findIndex((q) => q.ws === ws);
      if (qi !== -1) {
        const left = room.queue.splice(qi, 1)[0];
        notify(room, `${left.name} вышел из очереди`);
        sendQueued(room);
        broadcastState(room);
      }
    }
    maybeCleanupRoom(room); // пустую комнату удалим (с отсрочкой)
  });
});

// есть ли в комнате живые люди (среди игроков или в очереди); боты не считаются
function roomHasPeople(room) {
  const open = (ws) => ws && ws.readyState === ws.OPEN;
  return room.players.some((p) => !p.isBot && open(p.ws)) || room.queue.some((q) => open(q.ws));
}

// удалить пустую комнату через ROOM_GRACE_MS, если в ней так никто и не появится
const ROOM_GRACE_MS = Number(process.env.ROOM_GRACE_MS) || 300000; // 5 минут — на случай, если отвлеклись
function maybeCleanupRoom(room) {
  if (roomHasPeople(room)) {
    if (room.cleanupTimer) { clearTimeout(room.cleanupTimer); room.cleanupTimer = null; }
    return;
  }
  if (room.cleanupTimer) return; // уже запланировано
  room.cleanupTimer = setTimeout(() => {
    room.cleanupTimer = null;
    if (roomHasPeople(room)) return; // кто-то вернулся за это время
    if (room.botTimer) { clearTimeout(room.botTimer); room.botTimer = null; }
    rooms.delete(room.code);
    console.log(`Комната "${room.code}" удалена (пустая, прошло ${ROOM_GRACE_MS} мс)`);
  }, ROOM_GRACE_MS);
}

function handleMessage(ws, msg) {
  if (msg.type === 'join') {
    const code = (msg.room || 'family').toString().trim().toLowerCase().slice(0, 20) || 'family';
    const name = (msg.name || 'Игрок').toString().trim().slice(0, 16) || 'Игрок';
    const room = getRoom(code);

    ws.meta.room = room;
    // кто-то зашёл — отменяем запланированное удаление комнаты
    if (room.cleanupTimer) { clearTimeout(room.cleanupTimer); room.cleanupTimer = null; }

    // тот же игрок (по имени) — возврат в игру/лобби, даже если старое соединение зависло
    const existing = room.players.find((pl) => pl.name === name);
    if (existing) {
      if (existing.ws && existing.ws !== ws) {
        try { existing.ws.close(); } catch (_) {}
      }
      existing.ws = ws;
      notify(room, `${name} снова в игре`);
      broadcastState(room);
      return;
    }

    if (room.started) {
      // партия идёт — ставим в очередь до её окончания
      let q = room.queue.find((x) => x.name === name);
      if (q) {
        if (q.ws && q.ws !== ws) { try { q.ws.close(); } catch (_) {} }
        q.ws = ws; // переподключение того, кто уже в очереди
      } else {
        q = { name, ws };
        room.queue.push(q);
        notify(room, `${name} встал(а) в очередь ⏳`);
      }
      sendQueued(room);
      broadcastState(room); // показать очередь играющим
      return;
    }

    if (room.players.length < MAX_PLAYERS) {
      room.players.push({ id: room.players.length, name, ws, hand: [] });
      notify(room, `${name} в лобби`);
      broadcastState(room);
      return;
    }

    send(ws, { type: 'error', message: `Лобби заполнено (максимум ${MAX_PLAYERS} игрока). Подожди следующую партию или смени комнату.` });
    return;
  }

  const room = ws.meta.room;
  if (!room) return;
  const myIndex = room.players.findIndex((pl) => pl.ws === ws);
  if (myIndex === -1) return;

  // старт игры из лобби (любой игрок, если уже есть минимум двое)
  if (msg.type === 'start') {
    if (!room.started && room.players.length >= 2) {
      startGame(room);
      notify(room, 'Игра началась! 🎉');
      broadcastState(room);
    }
    return;
  }

  if (msg.type === 'restart') {
    if (room.players.length >= 2) {
      startGame(room);
      notify(room, 'Новая игра! 🔄');
      broadcastState(room);
    }
    return;
  }

  // добавить компьютер (только в лобби)
  if (msg.type === 'addBot') {
    if (!room.started && room.players.length < MAX_PLAYERS) {
      const diff = ['easy', 'medium', 'hard'].includes(msg.difficulty) ? msg.difficulty : 'easy';
      const n = room.players.filter((p) => p.isBot).length + 1;
      const name = `🤖 Бот ${n}`;
      room.players.push({ id: room.players.length, name, ws: null, hand: [], isBot: true, difficulty: diff });
      notify(room, `${name} (${diffLabel(diff)}) добавлен`);
      broadcastState(room);
    }
    return;
  }

  // убрать компьютер (только в лобби)
  if (msg.type === 'removeBot') {
    if (!room.started) {
      let removeIdx = -1;
      if (typeof msg.index === 'number' && room.players[msg.index] && room.players[msg.index].isBot) {
        removeIdx = msg.index;
      } else {
        for (let i = room.players.length - 1; i >= 0; i--) {
          if (room.players[i].isBot) { removeIdx = i; break; }
        }
      }
      if (removeIdx !== -1) {
        const b = room.players.splice(removeIdx, 1)[0];
        notify(room, `${b.name} убран`);
        broadcastState(room);
      }
    }
    return;
  }

  if (!room.started || room.winner) return;
  if (room.turn !== myIndex) {
    send(ws, { type: 'error', message: 'Сейчас не твой ход 🙂' });
    return;
  }

  const me = room.players[myIndex];

  if (msg.type === 'draw') {
    if (room.hasDrawn) {
      send(ws, { type: 'error', message: 'Ты уже взял карту — теперь нужно походить' });
      return;
    }
    applyDraw(room, myIndex);
    broadcastState(room);
    return;
  }

  if (msg.type === 'play') {
    const card = me.hand.find((c) => c.id === msg.cardId);
    if (!card) return;
    if (!canPlay(card, room.activeColor, topCard(room))) {
      send(ws, { type: 'error', message: 'Эту карту сейчас нельзя положить' });
      return;
    }
    if (card.kind === 'wild') {
      const chosen = COLORS.includes(msg.chosenColor) ? msg.chosenColor : null;
      if (!chosen) {
        send(ws, { type: 'needColor', cardId: card.id });
        return;
      }
      applyPlay(room, myIndex, card, chosen);
    } else {
      applyPlay(room, myIndex, card);
    }
    broadcastState(room);
    return;
  }
}

// ---------- Применение хода (общее для людей и ботов) ----------
function applyDraw(room, idx) {
  const me = room.players[idx];
  const top = topCard(room);
  const drawn = drawFromDeck(room, 1)[0];
  if (drawn) me.hand.push(drawn);
  if (drawn && canPlay(drawn, room.activeColor, top)) {
    // взятой картой можно сразу походить — ход остаётся, но повторно брать нельзя
    notify(room, `${me.name} берёт карту и может ею походить`);
    room.hasDrawn = true;
  } else {
    notify(room, `${me.name} берёт карту`);
    beginTurn(room, nextIndex(room, idx, 1));
  }
}

function applyPlay(room, idx, card, chosenColor) {
  const me = room.players[idx];
  const cardIdx = me.hand.findIndex((c) => c.id === card.id);
  if (cardIdx === -1) return;
  me.hand.splice(cardIdx, 1);
  room.discard.push(card);

  if (card.kind === 'wild') {
    room.activeColor = chosenColor;
    notify(room, `${me.name} меняет цвет на ${colorRu(chosenColor)} 🌈`);
  } else {
    room.activeColor = card.color;
  }

  // проверка победы
  if (me.hand.length === 0) {
    room.winner = { index: idx, name: me.name };
    room.started = false;
    notify(room, `🏆 ${me.name} победил(а)!`);
    promoteQueue(room); // ждущие в очереди заходят в игру
    return;
  }

  // эффекты (следующий игрок — по кругу; на двоих формула даёт тот же ход снова)
  let nextTurn = nextIndex(room, idx, 1);
  if (card.kind === 'skip') {
    const skipped = room.players[nextIndex(room, idx, 1)];
    notify(room, `${me.name} пропускает ход игрока ${skipped.name} ⊘`);
    if (isConnected(skipped)) {
      send(skipped.ws, { type: 'notice', emoji: '⊘', title: 'Пропуск хода', text: `${me.name} пропускает твой ход` });
    }
    nextTurn = nextIndex(room, idx, 2); // следующий пропускает ход
  } else if (card.kind === 'draw2') {
    const victim = room.players[nextIndex(room, idx, 1)];
    const drawn = drawFromDeck(room, 2);
    victim.hand.push(...drawn);
    notify(room, `${victim.name} берёт 2 карты (+2)`);
    if (isConnected(victim)) {
      send(victim.ws, { type: 'notice', emoji: '🃏', title: '+2', text: `${me.name} сыграл(а) +2 — ты берёшь 2 карты и пропускаешь ход` });
    }
    nextTurn = nextIndex(room, idx, 2); // следующий берёт карты и пропускает ход
  }

  beginTurn(room, nextTurn);
}

function colorRu(c) {
  return { red: 'красный', yellow: 'жёлтый', green: 'зелёный', blue: 'синий' }[c] || c;
}

function diffLabel(d) {
  return { easy: 'лёгкий', medium: 'средний', hard: 'сложный' }[d] || d;
}

// ---------- Компьютер (боты) ----------
const BOT_DELAY_MIN = 900;  // мс — компьютер «думает», не ходит мгновенно
const BOT_DELAY_MAX = 1700;

function rand(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

function hasHuman(room) {
  return room.players.some((p) => !p.isBot && isConnected(p));
}

// запланировать ход компьютера, если сейчас его очередь
function scheduleBot(room) {
  if (room.botTimer) return;                 // уже запланировано
  if (!room.started || room.winner) return;
  const cur = room.players[room.turn];
  if (!cur || !cur.isBot) return;
  if (!hasHuman(room)) return;               // нет живых игроков — не гоняем ботов вхолостую
  const seq = room.turnSeq;
  const delay = BOT_DELAY_MIN + Math.floor(Math.random() * (BOT_DELAY_MAX - BOT_DELAY_MIN));
  room.botTimer = setTimeout(() => {
    room.botTimer = null;
    if (!room.started || room.winner || room.turnSeq !== seq) return; // ситуация изменилась
    const p = room.players[room.turn];
    if (!p || !p.isBot) return;
    botPlay(room, room.turn);
    broadcastState(room); // внутри снова вызовет scheduleBot для следующего хода
  }, delay);
}

function botPlay(room, idx) {
  const me = room.players[idx];
  const top = topCard(room);
  const playable = me.hand.filter((c) => canPlay(c, room.activeColor, top));
  if (playable.length === 0) {
    applyDraw(room, idx);
    return;
  }
  const card = chooseBotCard(room, idx, playable);
  const color = card.kind === 'wild' ? chooseBotColor(me.hand, card, me.difficulty) : undefined;
  applyPlay(room, idx, card, color);
}

function colorCounts(hand) {
  const c = { red: 0, yellow: 0, green: 0, blue: 0 };
  for (const card of hand) if (card.color) c[card.color]++;
  return c;
}

function chooseBotCard(room, idx, playable) {
  const me = room.players[idx];
  const diff = me.difficulty || 'easy';

  // лёгкий: просто случайная подходящая карта
  if (diff === 'easy') return rand(playable);

  const nextCount = room.players[nextIndex(room, idx, 1)].hand.length;
  const specials = playable.filter((c) => c.kind === 'skip' || c.kind === 'draw2');
  const numbers = playable.filter((c) => c.kind === 'number');
  const wilds = playable.filter((c) => c.kind === 'wild');

  // если следующий игрок близок к победе — мешаем спецкартой (+2 приоритетнее пропуска)
  if (nextCount <= 2 && specials.length) {
    return specials.find((c) => c.kind === 'draw2') || specials[0];
  }

  if (diff === 'hard') {
    // играем цветную карту самого частого цвета в руке, бережём wild на потом
    const colored = numbers.concat(specials);
    if (colored.length) {
      const counts = colorCounts(me.hand);
      return colored.slice().sort((a, b) => (counts[b.color] || 0) - (counts[a.color] || 0))[0];
    }
    return wilds[0] || rand(playable);
  }

  // средний: предпочитаем не-wild (случайно среди них), wild — в крайнем случае
  const nonWild = numbers.concat(specials);
  return nonWild.length ? rand(nonWild) : rand(playable);
}

function chooseBotColor(hand, card, diff) {
  if (diff === 'easy') return rand(COLORS);
  // средний/сложный: самый частый цвет в оставшейся руке
  const counts = colorCounts(hand.filter((c) => c.id !== card.id));
  let best = null, bestN = -1;
  for (const col of COLORS) if (counts[col] > bestN) { bestN = counts[col]; best = col; }
  return best || rand(COLORS);
}

server.listen(PORT, '0.0.0.0', () => {
  console.log(`UNO Junior сервер запущен на http://0.0.0.0:${PORT}`);
});
