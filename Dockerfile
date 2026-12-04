FROM node:20-alpine

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY bin ./bin
COPY src ./src
COPY public ./public
COPY statusfile.example.yml ./

ENV STATUSFILE_CONFIG=/data/statusfile.yml
VOLUME /data
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:3000/api/health || exit 1

CMD ["node", "bin/statusfile.js"]
