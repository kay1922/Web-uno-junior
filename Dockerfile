FROM node:20-alpine

WORKDIR /app

# Сначала зависимости — для кэширования слоёв
COPY package.json ./
RUN npm install --omit=dev

# Затем код
COPY server.js ./
COPY public ./public

ENV PORT=3000
EXPOSE 3000

CMD ["node", "server.js"]
