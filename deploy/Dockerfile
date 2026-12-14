FROM node:20-alpine
WORKDIR /app
COPY app/package*.json ./
RUN npm ci --omit=dev
COPY app/ ./
ENV NODE_ENV=production
EXPOSE 3000
CMD ["node", "server/index.js"]
