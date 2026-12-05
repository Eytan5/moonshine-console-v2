# MoonShine console v2 — works on Koyeb, Fly.io, Docker anywhere.
FROM node:22-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY server.js ./
COPY lib ./lib
COPY public ./public
COPY sql ./sql
ENV NODE_ENV=production
ENV HOST=0.0.0.0
# Koyeb/Fly inject PORT; default for local docker runs
ENV PORT=8000
EXPOSE 8000
# Health: GET /api/health
CMD ["node", "server.js"]
