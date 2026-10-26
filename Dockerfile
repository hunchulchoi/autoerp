FROM node:26.12.1-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

FROM node:26.12.1-alpine AS build
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npm run build

FROM node:26.12.1-alpine AS run
RUN apk add --no-cache libc6-compat
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1
COPY --from=build --chown=node:node /app/.next ./.next
COPY --from=build --chown=node:node /app/public ./public
COPY --from=build --chown=node:node /app/assets ./assets
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/package.json ./package.json
# 데모 생성 파일 저장소 — named volume(autoerp-demo-files)이 마운트된다.
# 미리 node 소유로 만들어두면 빈 볼륨 초기화 시 소유권이 복사된다
RUN mkdir -p /app/data/demo-out && chown -R node:node /app/data
USER node
EXPOSE 3000
CMD ["sh", "-c", "exec ./node_modules/.bin/next start"]
