# 🦉 Trivia Trimax — tiempo real (Node + Socket.IO + Docker)

Trivia en vivo estilo Kahoot para la conferencia: sala con código, 3 vistas
(participante / proyector / expositor), ranking en vivo, animaciones de
acierto/error, pantalla de espera entre preguntas, podio y ruleta de desempate.
Pensada para ~400–450 personas usando sus celulares.

## Las 3 vistas

| Vista | URL | Dónde va |
|-------|-----|----------|
| **Participante** | `/` | El celular de cada asistente (entra con código + nombre) |
| **Proyector** | `/projector.html` | La pantalla grande (sólo muestra, sin botones) |
| **Expositor / Control** | `/control.html` | Tu laptop, protegido con token |

**Setup de una sola laptop con "ampliar":** abre dos pestañas del navegador.
Una con `/control.html` la dejas en la pantalla de la laptop (tú la ves). La otra
con `/projector.html` la arrastras al proyector y le das pantalla completa (F11).
Las dos se sincronizan solas contra la misma sala.

---

## 🚀 Despliegue con Docker (recomendado)

Requisitos en el VPS: Docker + Docker Compose.

```bash
# 1. Copia el proyecto al VPS y entra a la carpeta
cd trivia-trimax

# 2. Crea tu archivo de configuración
cp .env.example .env
nano .env        # cambia ADMIN_TOKEN y pon tu PUBLIC_URL

# 3. Levanta
docker compose up -d --build

# 4. Logs (ahí ves el código de sala y el token)
docker compose logs -f
```

Para bajar todo cuando termine el evento (no deja rastro):
```bash
docker compose down
```

### Variables (.env)

| Variable | Para qué | Default |
|----------|----------|---------|
| `PORT` | Puerto del host | `3000` |
| `ADMIN_TOKEN` | Contraseña del panel de control | `trimax-admin` ⚠️ cámbialo |
| `QUESTION_DURATION` | Segundos por pregunta | `30` |
| `ROOM_CODE` | Código fijo de sala (vacío = se genera tipo `TRX-1234`) | *(auto)* |
| `PUBLIC_URL` | URL pública del participante, para el **QR** del proyector | *(vacío)* |

---

## 🌐 Nginx (HTTPS + WebSocket)

Para servirlo en un dominio con SSL y que el WebSocket pase bien, en tu bloque
de Nginx:

```nginx
server {
    server_name trivia.trimax.pe;   # tu dominio

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;

        # --- CLAVE para WebSocket / Socket.IO ---
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";

        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 600s;
    }
}
```

Luego `certbot --nginx -d trivia.trimax.pe` para el SSL y listo. Pon esa misma
URL (`https://trivia.trimax.pe`) en `PUBLIC_URL` para que el QR del proyector
apunte ahí.

> **Importante para celulares:** si el sitio es HTTPS, todo bien. Diles a los
> asistentes que usen **datos móviles**, no el WiFi del local (450 dispositivos
> tumban cualquier router doméstico). Ese es el riesgo #1 real del evento.

---

## 🧪 Prueba de carga (simular 450 personas)

Antes del evento, valida que aguanta. Con el server corriendo:

```bash
# instala el cliente de prueba (sólo una vez)
npm install socket.io-client

# lanza 450 bots que se unen y responden
URL=https://trivia.trimax.pe CODE=TRX-1234 N=450 node loadtest.js
```

Mientras corre, lanza preguntas desde el panel de control y observa que los bots
respondan y el ranking se mueva. Vigila CPU/RAM del contenedor con
`docker stats trivia-trimax`.

---

## 🎮 Cómo se corre el evento (flujo del expositor)

1. Abres `/control.html`, metes tu token.
2. El proyector muestra el **código gigante** (y QR si pusiste `PUBLIC_URL`).
   La gente entra desde el celu, pone su nombre y queda en el lobby.
3. Cuando estén todos: **▶ Iniciar trivia**.
4. Cada pregunta corre 30s (o cierras antes con **⏹ Cerrar pregunta**).
   En tu panel ves la respuesta correcta (sólo tú), cuántos respondieron y el ranking.
5. **Continuar →** muestra el resultado, luego pasas a la **pantalla de espera**
   (ahí haces tu show). Cuando quieras: **▶ Lanzar pregunta N**.
6. Tras la última: **🏁 Mostrar podio**. Si hay empate en el 1er lugar, aparece
   **🎡 Desempatar con ruleta**.
7. **↺ Reiniciar** deja todo limpio para otra ronda (mantiene el código).

## 🛟 Cosas a favor

- **Anti-trampa:** la respuesta correcta nunca se envía al celular ni al
  proyector hasta que tú reveles. El puntaje se calcula en el servidor.
- **Recuperación:** el estado se guarda en `data/state.json`. Si el contenedor
  se reinicia en pleno evento, vuelve solo a donde estaba y los celulares
  reconectan automáticamente.
- **Scoring acierto + velocidad:** correcto = 500–1000 pts según rapidez. Reduce
  empates de forma natural.

## Estructura

```
trivia-trimax/
├── server.js            # toda la lógica de tiempo real
├── questions.json       # las 20 preguntas (edítalas aquí)
├── public/
│   ├── index.html       # participante (celular)
│   ├── projector.html   # proyector
│   ├── control.html     # expositor
│   ├── shared.css       # tema Trimax
│   └── assets/          # logo + búho
├── loadtest.js          # simulador de 450 personas
├── Dockerfile
├── docker-compose.yml
└── .env.example
```

Para cambiar preguntas: edita `questions.json` (`correct` es el índice 0-based de
la opción correcta) y reconstruye con `docker compose up -d --build`.
