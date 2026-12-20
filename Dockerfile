FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY . .
ENV NODE_ENV=production
USER node
EXPOSE 3000
# The same image runs the API (default), the worker (node src/worker.js) and migrations (node src/migrate.js).
CMD ["node", "src/server.js"]
