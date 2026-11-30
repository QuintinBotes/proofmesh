FROM node:22 AS build
WORKDIR /app
COPY package.json tsconfig.json ./
COPY . .
RUN npm run build

FROM node:22-slim AS runtime
WORKDIR /app
COPY --from=build /app/dist ./dist
CMD ["node", "dist/server.js"]
