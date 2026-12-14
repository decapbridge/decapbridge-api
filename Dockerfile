FROM node:22

WORKDIR /app

ARG SOURCE_COMMIT
ENV SOURCE_COMMIT=${SOURCE_COMMIT}

COPY package.json package-lock.json ./
RUN npm ci

COPY . .
RUN ./run build

ENV \
  NODE_ENV="production" \
  PORT=80 \
  TZ="America/Montreal"

EXPOSE 80
CMD ["./run", "start"]
