FROM node:26.5.0-alpine

WORKDIR /app

ENV NODE_ENV=production \
    PORT=8080 \
    DB_PATH=/app/artifacts/voice_safety.db \
    LOG_LEVEL=info

COPY package.json package-lock.json tsconfig.json ./
COPY policies ./policies
COPY data ./data
COPY src ./src
COPY tests ./tests

RUN mkdir -p /app/artifacts && npm ci --ignore-scripts

EXPOSE 8080

CMD ["node", "src/cli.ts", "run"]
