FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY *.mjs context*.md ./
RUN mkdir output && chown node:node output
USER node
CMD ["node", "server.mjs"]
