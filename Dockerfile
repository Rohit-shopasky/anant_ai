# ---------- BUILD STAGE ----------
FROM node:20-alpine AS builder

WORKDIR /usr/src/app

# Copy workspace config and lock file
COPY package.json package-lock.json ./

# Copy common package
COPY common/package.json ./common/

# Install dependencies (cached layer)
RUN npm ci --no-audit --prefer-offline

# Copy source files
COPY common/ ./common/
COPY src/ ./src/
COPY public/ ./public/
COPY tsconfig.json types.d.ts ./

# Build common package first, then main service
RUN npm run build


# ---------- PRODUCTION STAGE ----------
FROM node:20-alpine

WORKDIR /usr/src/app

# Copy only required files
COPY --from=builder /usr/src/app/dist ./dist
COPY --from=builder /usr/src/app/common/dist ./common/dist
COPY --from=builder /usr/src/app/common/package.json ./common/
COPY --from=builder /usr/src/app/public ./public
COPY --from=builder /usr/src/app/node_modules ./node_modules
COPY --from=builder /usr/src/app/package.json ./

EXPOSE 3000

CMD ["node", "dist/src/index.js"]
