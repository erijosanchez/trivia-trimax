# Imagen ligera, sin módulos nativos (express, socket.io y qrcode son JS puro)
FROM node:20-alpine

WORKDIR /app

# Instala dependencias de producción primero (mejor cache)
COPY package.json ./
RUN npm install --omit=dev

# Copia el resto del proyecto
COPY . .

# El estado persistente vive en /app/data (montado como volumen)
RUN mkdir -p /app/data

EXPOSE 3000

# Healthcheck simple
HEALTHCHECK --interval=30s --timeout=4s --start-period=5s \
  CMD wget -qO- http://localhost:3000/health || exit 1

CMD ["node", "server.js"]
