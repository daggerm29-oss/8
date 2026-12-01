const app = require('fastify')();
app.get('/', async () => 'Hello fastify');
app.listen({ port: Number(process.env.PORT) || 3000, host: '127.0.0.1' });
