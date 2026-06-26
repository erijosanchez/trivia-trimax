/* ============================================================
   TRIVIA TRIMAX — servidor de tiempo real
   Node + Express + Socket.IO + persistencia JSON
   ============================================================ */
const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { Server } = require('socket.io');
const QRCode = require('qrcode');

// ---------- Config ----------
const PORT = parseInt(process.env.PORT || '3000', 10);
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || 'trimax-admin';
const QUESTION_DURATION = parseInt(process.env.QUESTION_DURATION || '30', 10); // segundos
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const PUBLIC_URL = process.env.PUBLIC_URL || ''; // ej: https://trivia.trimax.pe  (para el QR)
const QUESTIONS = require('./questions.json');

fs.mkdirSync(DATA_DIR, { recursive: true });

// Una pregunta puede tener 1 o varias respuestas correctas (q.correct = índice o array)
function correctSet(q) { return Array.isArray(q.correct) ? q.correct : [q.correct]; }
function isCorrect(q, option) { return correctSet(q).includes(option); }

// La pregunta de "calentamiento" (q.practice) no suma puntaje ni cuenta en la numeración.
const REAL_TOTAL = QUESTIONS.filter(q => !q.practice).length;
function displayNumber(qi) { // número 1-based entre las preguntas reales (las que sí puntúan)
  let n = 0;
  for (let i = 0; i <= qi && i < QUESTIONS.length; i++) if (!QUESTIONS[i].practice) n++;
  return n;
}

// ---------- Estado del juego ----------
function freshState() {
  return {
    roomCode: (process.env.ROOM_CODE || ('TRX-' + Math.floor(1000 + Math.random() * 9000))).toUpperCase(),
    phase: 'lobby',          // lobby | question | reveal | standby | podium | roulette
    questionIndex: -1,
    players: {},             // id -> { id, name, score, joinedAt }
    answers: {},             // questionIndex -> { playerId -> { option, points, at } }
    questionDeadline: null,
    tieNames: [],
    tieIds: [],
    rouletteWinner: null,
  };
}

function loadState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const g = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      // Si el server cayó en plena pregunta, no reanudamos el timer:
      // pasamos a 'reveal' para que el expositor retome con control.
      if (g.phase === 'question') { g.phase = 'reveal'; g.questionDeadline = null; }
      console.log('[state] recuperado desde disco. Jugadores:', Object.keys(g.players || {}).length);
      return g;
    }
  } catch (e) { console.error('[state] error al cargar:', e.message); }
  return null;
}

let game = loadState() || freshState();

// ---------- Persistencia (escritura atómica, throttled) ----------
let saveTimer = null, dirty = false;
function persist() {
  dirty = true;
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    if (!dirty) return;
    dirty = false;
    try {
      const tmp = STATE_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(game));
      fs.renameSync(tmp, STATE_FILE);
    } catch (e) { console.error('[persist]', e.message); }
  }, 400);
}

// ---------- Helpers ----------
const playerSockets = {}; // playerId -> socket.id

function distribution(qi) {
  const a = game.answers[qi] || {};
  const dist = QUESTIONS[qi] ? QUESTIONS[qi].opts.map(() => 0) : [];
  Object.values(a).forEach(ans => { if (ans.option >= 0 && ans.option < dist.length) dist[ans.option]++; });
  return dist;
}

function timeLeft() {
  if (game.phase !== 'question' || !game.questionDeadline) return 0;
  return Math.max(0, Math.ceil((game.questionDeadline - Date.now()) / 1000));
}

function ranking() {
  return Object.values(game.players)
    .sort((a, b) => b.score - a.score || a.joinedAt - b.joinedAt)
    .map((p, i) => ({ id: p.id, name: p.name, score: p.score, rank: i + 1 }));
}

function publicQuestion() {
  const qi = game.questionIndex;
  if (qi < 0 || qi >= QUESTIONS.length) return null;
  const q = QUESTIONS[qi];
  const base = {
    index: qi, total: QUESTIONS.length, category: q.cat,
    text: q.q, options: q.opts, duration: QUESTION_DURATION,
    practice: !!q.practice, displayNumber: displayNumber(qi), realTotal: REAL_TOTAL,
  };
  // El índice correcto SÓLO se revela en fase reveal/podium (anti-trampa)
  if (game.phase === 'reveal' || game.phase === 'podium' || game.phase === 'roulette') {
    base.correct = correctSet(q);   // siempre array para el cliente
    base.distribution = distribution(qi);
    base.answered = Object.keys(game.answers[qi] || {}).length;
  }
  return base;
}

let qrDataUrl = '';
function snapshot() {
  return {
    roomCode: game.roomCode,
    phase: game.phase,
    questionIndex: game.questionIndex,
    totalQuestions: QUESTIONS.length,
    realTotal: REAL_TOTAL,
    nextNumber: (game.questionIndex + 1 < QUESTIONS.length) ? displayNumber(game.questionIndex + 1) : null,
    playerCount: Object.keys(game.players).length,
    question: publicQuestion(),
    timeLeft: timeLeft(),
    tieNames: game.tieNames || [],
    rouletteWinner: game.rouletteWinner,
    qr: qrDataUrl,
    joinUrl: PUBLIC_URL || null,
  };
}

// ---------- Broadcasts ----------
function bState() { io.emit('state', snapshot()); }
function bRanking() { io.emit('ranking', ranking()); }
function bPlayers() {
  io.emit('players', {
    count: Object.keys(game.players).length,
    list: Object.values(game.players).map(p => ({ id: p.id, name: p.name })),
  });
}
function bAnswered() {
  const a = game.answers[game.questionIndex] || {};
  io.emit('answered', { answered: Object.keys(a).length, total: Object.keys(game.players).length });
}
let rankTimer = null;
function bRankingThrottled() {
  if (rankTimer) return;
  rankTimer = setTimeout(() => { rankTimer = null; bRanking(); }, 300);
}

// ---------- Timer de pregunta ----------
let tickInterval = null;
function startTimer() {
  clearInterval(tickInterval);
  tickInterval = setInterval(() => {
    const tl = timeLeft();
    io.emit('tick', { timeLeft: tl });
    if (tl <= 0) { clearInterval(tickInterval); doReveal(); }
  }, 1000);
}

// ---------- Acciones del juego ----------
function launchQuestion() {
  const next = game.questionIndex + 1;
  if (next >= QUESTIONS.length) { showPodium(); return; }
  game.questionIndex = next;
  game.phase = 'question';
  game.answers[next] = game.answers[next] || {};
  game.questionDeadline = Date.now() + QUESTION_DURATION * 1000;
  game.rouletteWinner = null; game.tieNames = []; game.tieIds = [];
  persist(); bState(); bAnswered(); startTimer();
  console.log(`[juego] Pregunta ${next + 1}/${QUESTIONS.length} lanzada`);
}

function doReveal() {
  clearInterval(tickInterval);
  if (game.phase !== 'question') return;
  game.phase = 'reveal';
  game.questionDeadline = null;
  persist(); bState(); bRanking();

  // Feedback individual (la animación 🎉/😵) — controlada por el expositor
  const qi = game.questionIndex;
  const q = QUESTIONS[qi];
  const a = game.answers[qi] || {};
  const rk = ranking();
  const rankMap = {}; rk.forEach(r => rankMap[r.id] = r.rank);
  for (const pid of Object.keys(game.players)) {
    const sid = playerSockets[pid];
    if (!sid) continue;
    const ans = a[pid];
    io.to(sid).emit('feedback', {
      answered: !!ans,
      correct: !!ans && isCorrect(q, ans.option),
      points: ans ? ans.points : 0,
      totalScore: game.players[pid].score,
      rank: rankMap[pid],
      practice: !!q.practice,
    });
  }
  console.log(`[juego] Resultado pregunta ${qi + 1} revelado`);
}

function showStandby() { game.phase = 'standby'; game.questionDeadline = null; persist(); bState(); bRanking(); }

function showPodium() {
  clearInterval(tickInterval);
  game.phase = 'podium';
  const rk = ranking();
  const topScore = rk.length ? rk[0].score : 0;
  const tied = rk.filter(r => r.score === topScore && topScore > 0);
  game.tieNames = tied.length > 1 ? tied.map(t => t.name) : [];
  game.tieIds = tied.length > 1 ? tied.map(t => t.id) : [];
  game.rouletteWinner = null;
  persist(); bState(); bRanking();
  console.log('[juego] Podio. Empate 1er lugar:', game.tieNames.length || 'no');
}

function spinRoulette() {
  if (!game.tieNames || game.tieNames.length < 2) return;
  const idx = crypto.randomInt(game.tieNames.length);
  game.rouletteWinner = idx;
  game.phase = 'roulette';
  persist();
  io.emit('roulette', { names: game.tieNames, winnerIndex: idx });
  bState();
  console.log('[juego] Ruleta de desempate. Ganador:', game.tieNames[idx]);
}

function resetGame(newCode) {
  clearInterval(tickInterval);
  const code = newCode ? ('TRX-' + Math.floor(1000 + Math.random() * 9000)).toUpperCase() : game.roomCode;
  for (const k of Object.keys(playerSockets)) delete playerSockets[k];
  // Avisa a los celulares para que limpien su sesión local y recarguen
  // (si no, el playerId viejo queda en localStorage y "no aparecen" hasta borrar caché).
  io.to('players').emit('session:reset');
  game = freshState();
  game.roomCode = code;
  persist(); bState(); bRanking(); bPlayers();
  console.log('[juego] Reiniciado. Código:', code);
}

// ---------- Servidor ----------
const app = express();
app.use(express.static(path.join(__dirname, 'public')));
app.get('/health', (_, res) => res.json({ ok: true, phase: game.phase, players: Object.keys(game.players).length }));

const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' }, pingTimeout: 20000 });

io.on('connection', (socket) => {
  // --- ADMIN (expositor) ---
  socket.on('admin:join', ({ token }) => {
    if (token !== ADMIN_TOKEN) { socket.emit('admin:denied'); return; }
    socket.data.role = 'admin'; socket.join('admin');
    socket.emit('admin:ok');
    socket.emit('admin:key', QUESTIONS.map(q => correctSet(q))); // clave de respuestas (sólo admin)
    socket.emit('state', snapshot());
    socket.emit('ranking', ranking());
    socket.emit('players', { count: Object.keys(game.players).length, list: Object.values(game.players).map(p => ({ id: p.id, name: p.name })) });
  });

  socket.on('admin:action', ({ token, action, payload }) => {
    if (token !== ADMIN_TOKEN) return;
    switch (action) {
      case 'launch':  launchQuestion(); break;   // lobby/standby -> siguiente pregunta
      case 'close':   doReveal(); break;         // cerrar pregunta antes de tiempo
      case 'standby': showStandby(); break;      // pantalla de espera
      case 'podium':  showPodium(); break;
      case 'spin':    spinRoulette(); break;
      case 'reset':   resetGame(payload && payload.newCode); break;
      default: break;
    }
  });

  // --- PROYECTOR (pantalla grande, solo lectura) ---
  socket.on('projector:join', () => {
    socket.data.role = 'projector'; socket.join('projector');
    socket.emit('state', snapshot());
    socket.emit('ranking', ranking());
  });

  // --- PARTICIPANTE (celular) ---
  socket.on('player:join', ({ code, name, playerId }, cb) => {
    if ((code || '').toUpperCase().trim() !== game.roomCode) {
      cb && cb({ error: 'Código incorrecto. Revisa la pantalla.' }); return;
    }
    name = (name || '').toString().trim().slice(0, 24) || 'Anónimo';
    let id = (playerId && game.players[playerId]) ? playerId : crypto.randomUUID();
    if (!game.players[id]) {
      game.players[id] = { id, name, score: 0, joinedAt: Date.now() };
    } else {
      game.players[id].name = name; // actualiza nombre al reconectar
    }
    playerSockets[id] = socket.id;
    socket.data.role = 'player'; socket.data.playerId = id; socket.join('players');

    cb && cb({ ok: true, playerId: id, name });
    socket.emit('state', snapshot());
    // ¿ya respondió la pregunta actual? (al reconectar)
    if (game.phase === 'question') {
      const a = game.answers[game.questionIndex] || {};
      if (a[id]) socket.emit('answer:ack', { locked: false, option: a[id].option });
    }
    persist(); bPlayers(); bRankingThrottled();
  });

  socket.on('player:answer', ({ index, option }) => {
    const id = socket.data.playerId; if (!id || !game.players[id]) return;
    if (game.phase !== 'question' || index !== game.questionIndex) return;
    if (!game.questionDeadline || Date.now() > game.questionDeadline) return;
    const a = game.answers[game.questionIndex] = game.answers[game.questionIndex] || {};
    const prev = a[id];
    if (prev && prev.option === option) return; // mismo voto: nada que cambiar
    const q = QUESTIONS[game.questionIndex];
    const correct = isCorrect(q, option);
    const frac = Math.max(0, (game.questionDeadline - Date.now()) / (QUESTION_DURATION * 1000));
    // El puntaje se calcula con el momento de la respuesta FINAL (este cambio).
    // La pregunta de calentamiento no otorga puntos (no cuenta para el ranking).
    const points = (correct && !q.practice) ? Math.round(500 + 500 * frac) : 0;
    if (prev) game.players[id].score -= prev.points; // revierte el voto anterior antes de aplicar el nuevo
    a[id] = { option, points, at: Date.now() };
    game.players[id].score += points;   // ranking en vivo (la animación de acierto se guarda para el reveal)
    persist();
    socket.emit('answer:ack', { locked: false, option }); // se puede cambiar mientras quede tiempo
    bAnswered(); bRankingThrottled();
  });

  socket.on('disconnect', () => {
    const id = socket.data.playerId;
    if (id && playerSockets[id] === socket.id) delete playerSockets[id];
    if (socket.data.role === 'player') bPlayers();
  });
});

// ---------- Arranque ----------
(async function start() {
  if (PUBLIC_URL) {
    try { qrDataUrl = await QRCode.toDataURL(PUBLIC_URL, { margin: 1, width: 320 }); } catch (e) {}
  }
  server.listen(PORT, () => {
    console.log('========================================');
    console.log(' TRIVIA TRIMAX activa en el puerto', PORT);
    console.log(' Código de sala :', game.roomCode);
    console.log(' Token admin    :', ADMIN_TOKEN);
    console.log(' Duración/preg  :', QUESTION_DURATION, 's');
    console.log(' Participante   : /            (celular)');
    console.log(' Expositor      : /control.html');
    console.log(' Proyector      : /projector.html');
    console.log('========================================');
  });
})();

// Cierre ordenado: guarda el estado final
['SIGINT', 'SIGTERM'].forEach(sig => process.on(sig, () => {
  try { fs.writeFileSync(STATE_FILE, JSON.stringify(game)); } catch (e) {}
  process.exit(0);
}));
