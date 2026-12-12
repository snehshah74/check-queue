FROM node:22-alpine
WORKDIR /app
COPY . .
RUN node build-pages.js
ENV PORT=3000
EXPOSE 3000
USER node
CMD ["node", "server.js"]
