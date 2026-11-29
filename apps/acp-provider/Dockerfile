FROM node:22-slim
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY dist ./dist
CMD ["node", "dist/index.js"]
