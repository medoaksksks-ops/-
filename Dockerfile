FROM node:20-slim

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    ffmpeg \
    && rm -rf /var/lib/apt/lists/*

COPY package.json ./
RUN npm install --omit=dev

COPY server.js ./
COPY default.wvd ./

RUN mkdir -p uploads downloads && cp default.wvd uploads/default.wvd

ENV PORT=3000
EXPOSE 3000

CMD ["node", "server.js"]
