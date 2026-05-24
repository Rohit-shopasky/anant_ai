FROM node:20-alpine

WORKDIR /usr/src/app

COPY package.json package-lock.json* ./
RUN npm install --omit=dev --no-audit --prefer-offline

COPY index.js ./

EXPOSE 5000

CMD ["node", "index.js"]
