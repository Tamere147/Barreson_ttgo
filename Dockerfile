FROM node:20-alpine

WORKDIR /app
ENV NODE_ENV=production

# dépendances de production seulement (pg-mem sert uniquement aux tests)
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY . .

EXPOSE 3000
USER node

CMD ["node", "server.mjs"]
