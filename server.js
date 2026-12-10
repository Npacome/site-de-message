const express = require('express');
const http = require('http');
const https = require('https');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { Server } = require('socket.io');

const HTTP_PORT = process.env.PORT || 3000;
const HOSTED = !!process.env.PORT; // en ligne (Render, etc.) : l'hébergeur fournit déjà le HTTPS
const CODE = process.env.ACCESS_CODE || ''; // code d'accès optionnel
const HTTPS_PORT = 3443;

const app = express();
app.use(express.static(path.join(__dirname, 'public')));

const io = new Server({ maxHttpBufferSize: 1.2e7 });
io.use((s, next) => {
  if (CODE && (s.handshake.auth || {}).code !== CODE) return next(new Error('code'));
  next();
});

// ---- Stockage simple dans un fichier JSON ----
const DB = path.join(__dirname, 'data.json');
let db = { users: {}, msgs: [] };
try { db = JSON.parse(fs.readFileSync(DB, 'utf8')); } catch (e) {}
let timer;
const save = () => {
  clearTimeout(timer);
  timer = setTimeout(() => fs.writeFile(DB, JSON.stringify(db), () => {}), 800);
};

const online = {}; // id utilisateur -> id socket
const publicUsers = () =>
  Object.values(db.users).map((u) => ({ ...u, online: !!online[u.id] }));

io.on('connection', (s) => {
  s.on('join', (p) => {
    if (!p || !p.id || !p.name) return;
    s.data.id = p.id;
    online[p.id] = s.id;
    db.users[p.id] = {
      id: p.id,
      name: String(p.name).slice(0, 30),
      about: String(p.about || '').slice(0, 80),
      avatar: p.avatar || '',
    };
    save();
    io.emit('users', publicUsers());
    s.emit('history', db.msgs.filter((m) => m.to === 'all' || m.to === p.id || m.from === p.id));
  });

  s.on('msg', (m) => {
    const id = s.data.id;
    if (!id || !m || !m.to) return;
    const text = String(m.text || '').slice(0, 4000);
    if (!text && !m.img) return;
    const msg = {
      id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      from: id,
      to: m.to,
      type: m.img ? 'image' : 'text',
      text,
      img: m.img || '',
      ts: Date.now(),
    };
    db.msgs.push(msg);
    if (db.msgs.length > 300) db.msgs.shift();
    save();
    if (msg.to === 'all') return io.emit('msg', msg);
    s.emit('msg', msg);
    if (online[msg.to]) io.to(online[msg.to]).emit('msg', msg);
  });

  // Signalisation WebRTC (offre, réponse, candidats ICE, raccrocher)
  s.on('signal', ({ to, data }) => {
    if (online[to]) io.to(online[to]).emit('signal', { from: s.data.id, data });
  });

  s.on('disconnect', () => {
    const id = s.data.id;
    if (id && online[id] === s.id) {
      delete online[id];
      io.emit('users', publicUsers());
    }
  });
});

// ---- HTTP ----
const httpServer = http.createServer(app);
io.attach(httpServer);
httpServer.listen(HTTP_PORT, '0.0.0.0');

// ---- HTTPS (nécessaire pour micro/caméra depuis un autre appareil) ----
const ips = Object.values(os.networkInterfaces())
  .flat()
  .filter((i) => i && i.family === 'IPv4' && !i.internal)
  .map((i) => i.address);

if (!HOSTED) try {
  const certFile = path.join(__dirname, 'cert.json');
  let pems;
  try { pems = JSON.parse(fs.readFileSync(certFile, 'utf8')); } catch (e) {}
  if (!pems) {
    const selfsigned = require('selfsigned');
    const gen = selfsigned.generate([{ name: 'commonName', value: 'messagerie-locale' }], {
      days: 825,
      keySize: 2048,
      algorithm: 'sha256',
      extensions: [{
        name: 'subjectAltName',
        altNames: [
          { type: 2, value: 'localhost' },
          { type: 7, ip: '127.0.0.1' },
          ...ips.map((ip) => ({ type: 7, ip })),
        ],
      }],
    });
    pems = { key: gen.private, cert: gen.cert };
    fs.writeFileSync(certFile, JSON.stringify(pems));
  }
  const httpsServer = https.createServer(pems, app);
  io.attach(httpsServer);
  httpsServer.listen(HTTPS_PORT, '0.0.0.0');
} catch (e) {
  console.log('HTTPS indisponible :', e.message);
}

console.log('\n  Messagerie locale prête\n');
console.log('  Sur cet ordinateur :   http://localhost:' + HTTP_PORT);
ips.forEach((ip) => {
  console.log('  Messages + photos :    http://' + ip + ':' + HTTP_PORT);
  console.log('  Avec appels audio/vidéo : https://' + ip + ':' + HTTPS_PORT + '  (accepter l\'avertissement du navigateur)');
});
console.log('');
