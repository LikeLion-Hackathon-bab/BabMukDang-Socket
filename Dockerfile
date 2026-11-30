# 빌드 단계: 개발 의존성(typescript, nest cli)까지 받아 빌드한 뒤 운영 의존성만 남긴다.
# NODE_ENV 빌드 인자는 예전 compose(args: NODE_ENV)와 맞추려고 남겨 둔다. 빌드에는 쓰지 않는다.
FROM node:22-alpine AS build
ARG NODE_ENV=production
WORKDIR /app
COPY package*.json ./
RUN npm ci --include=dev --no-audit --no-fund
COPY . .
RUN npm run build && npm prune --omit=dev

# 실행 단계: 빌드 결과와 운영 의존성만 담고 root 가 아닌 node 사용자로 돈다.
FROM node:22-alpine
ARG PORT=3000
ENV NODE_ENV=production
ENV PORT=${PORT}
WORKDIR /app
COPY --from=build /app/package*.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
USER node
EXPOSE ${PORT}
CMD ["node", "dist/main"]
