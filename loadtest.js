/* ============================================================
   LOAD TEST — simula N participantes conectándose y respondiendo
   Uso:
     URL=http://localhost:3000 CODE=TRX-1234 N=450 node loadtest.js
   Requiere: npm install socket.io-client  (está en devDependencies)
   ============================================================ */
const { io } = require('socket.io-client');

const URL = process.env.URL || 'http://localhost:3000';
const CODE = process.env.CODE || 'TRX-1234';
const N = parseInt(process.env.N || '450', 10);

let connected = 0, joined = 0, answered = 0, errors = 0;
const bots = [];

console.log(`\n> Simulando ${N} participantes contra ${URL} (código ${CODE})\n`);

for (let i = 0; i < N; i++) {
  // escalona las conexiones para imitar a gente entrando (no todos en el mismo ms)
  setTimeout(() => {
    const socket = io(URL, { transports: ['websocket'], reconnection: false });
    const bot = { socket, id: null, answeredQ: -1 };
    bots.push(bot);

    socket.on('connect', () => {
      connected++;
      socket.emit('player:join', { code: CODE, name: `Bot ${i + 1}` }, (res) => {
        if (res && res.ok) { joined++; bot.id = res.playerId; }
        else { errors++; }
      });
    });

    socket.on('connect_error', () => { errors++; });

    // Responde cuando hay pregunta activa
    socket.on('state', (s) => {
      if (s.phase === 'question' && s.question && bot.answeredQ !== s.question.index) {
        bot.answeredQ = s.question.index;
        const delay = 500 + Math.random() * Math.min(20000, (s.timeLeft - 2) * 1000);
        setTimeout(() => {
          const pick = Math.floor(Math.random() * s.question.options.length);
          socket.emit('player:answer', { index: s.question.index, option: pick });
          answered++;
        }, delay);
      }
    });
  }, i * 8); // ~8ms entre conexiones => 450 en ~3.6s
}

setInterval(() => {
  console.log(`conectados=${connected}  unidos=${joined}  respuestas=${answered}  errores=${errors}`);
}, 2000);

process.on('SIGINT', () => {
  console.log('\nCerrando bots...');
  bots.forEach(b => b.socket.close());
  process.exit(0);
});
