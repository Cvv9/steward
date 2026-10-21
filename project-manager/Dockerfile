FROM node:22-alpine

WORKDIR /app
COPY package.json ./
COPY server.mjs ./
COPY auth.mjs ./
COPY project-records.mjs ./
COPY reconcile-projects.mjs ./

ENV NODE_ENV=production
EXPOSE 8790
CMD ["npm", "start"]
